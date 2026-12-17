import * as pdfjsLib from "/pdf-reader/vendor/pdfjs/build/pdf.mjs";
import {
  EventBus,
  PDFFindController,
  PDFLinkService,
  PDFViewer,
} from "/pdf-reader/vendor/pdfjs/web/pdf_viewer.mjs";
import {
  collectHighlights,
  rectsToQuadPoints,
  snapshotSelection,
} from "/pdf-reader/annotations.js";


pdfjsLib.GlobalWorkerOptions.workerSrc = "/pdf-reader/vendor/pdfjs/build/pdf.worker.mjs";

const API_ROOT = "/pdf-reader/api";
const ANCHOR_VIEWPORT_RATIO = 0.25;
const SAVE_DELAY_MS = 900;
const ZOOM_DRAWING_DELAY_MS = 250;
const MIN_READER_SCALE = 0.25;
const MAX_READER_SCALE = 5;
const DEFAULT_MOBILE_ZOOM_PERCENT = 200;
const MIN_MOBILE_ZOOM_PERCENT = 100;
const MAX_MOBILE_ZOOM_PERCENT = 500;
const PRESET_SCALE_MODES = ["page-width", "page-fit", "auto"];
const MAX_ZOOM_RATIO = 20;
const SELECTION_DELAY_MS = 150;
const CONFIRM_TIMEOUT_MS = 3000;
const PLATFORM = isMobilePlatform() ? "mobile" : "desktop";

const elements = {
  appLoading: document.getElementById("appLoading"),
  libraryView: document.getElementById("libraryView"),
  readerView: document.getElementById("readerView"),
  continueSection: document.getElementById("continueSection"),
  continueButton: document.getElementById("continueButton"),
  librarySearch: document.getElementById("librarySearch"),
  librarySort: document.getElementById("librarySort"),
  mobileZoom: document.getElementById("mobileZoom"),
  refreshLibrary: document.getElementById("refreshLibrary"),
  breadcrumbs: document.getElementById("breadcrumbs"),
  libraryListHeading: document.getElementById("libraryListHeading"),
  libraryGrid: document.getElementById("libraryGrid"),
  emptyLibrary: document.getElementById("emptyLibrary"),
  backToLibrary: document.getElementById("backToLibrary"),
  closeDocument: document.getElementById("closeDocument"),
  toggleSidebar: document.getElementById("toggleSidebar"),
  downloadDocument: document.getElementById("downloadDocument"),
  readerBody: document.getElementById("readerBody"),
  readerSidebar: document.getElementById("readerSidebar"),
  sidebarScrim: document.getElementById("sidebarScrim"),
  thumbnailsTab: document.getElementById("thumbnailsTab"),
  outlineTab: document.getElementById("outlineTab"),
  thumbnailPanel: document.getElementById("thumbnailPanel"),
  outlinePanel: document.getElementById("outlinePanel"),
  outlineView: document.getElementById("outlineView"),
  commentsTab: document.getElementById("commentsTab"),
  commentsPanel: document.getElementById("commentsPanel"),
  commentsView: document.getElementById("commentsView"),
  commentSelectionButton: document.getElementById("commentSelectionButton"),
  commentForm: document.getElementById("commentForm"),
  commentFormTitle: document.getElementById("commentFormTitle"),
  commentQuote: document.getElementById("commentQuote"),
  commentInput: document.getElementById("commentInput"),
  commentDelete: document.getElementById("commentDelete"),
  commentCancel: document.getElementById("commentCancel"),
  commentSave: document.getElementById("commentSave"),
  readerTitle: document.getElementById("readerTitle"),
  previousPage: document.getElementById("previousPage"),
  nextPage: document.getElementById("nextPage"),
  pageNumber: document.getElementById("pageNumber"),
  pageCount: document.getElementById("pageCount"),
  zoomOut: document.getElementById("zoomOut"),
  zoomIn: document.getElementById("zoomIn"),
  scaleMode: document.getElementById("scaleMode"),
  findForm: document.getElementById("findForm"),
  findInput: document.getElementById("findInput"),
  findPrevious: document.getElementById("findPrevious"),
  findStatus: document.getElementById("findStatus"),
  viewerContainer: document.getElementById("viewerContainer"),
  viewer: document.getElementById("viewer"),
  thumbnailView: document.getElementById("thumbnailView"),
  readerLoading: document.getElementById("readerLoading"),
  readerLoadingText: document.getElementById("readerLoadingText"),
  toast: document.getElementById("toast"),
};

const eventBus = new EventBus();
const linkService = new PDFLinkService({ eventBus, ignoreDestinationZoom: true });
const findController = new PDFFindController({ eventBus, linkService });
const pdfViewer = new PDFViewer({
  container: elements.viewerContainer,
  viewer: elements.viewer,
  eventBus,
  linkService,
  findController,
  textLayerMode: 2,
  annotationMode: 2,
});
linkService.setViewer(pdfViewer);

let documents = [];
let currentFolder = "";
let currentDocument = null;
let pdfDocument = null;
let loadingTask = null;
let pendingRestore = null;
let restoringPosition = false;
let saveTimer = null;
let pendingSave = null;
let saveLoop = null;
let lastKnownUpdate = null;
let toastTimer = null;
let documentGeneration = 0;
let thumbnailObserver = null;
let lastLocalPosition = null;
let resizeTimer = null;
let selectedLibraryRow = null;
let wheelUnusedFactor = 1;
let touchUnusedFactor = 1;
let touchPinch = null;
let mobileZoomPercent = DEFAULT_MOBILE_ZOOM_PERCENT;
// Saved zoom of the current document on this platform; null means platform default.
let documentZoom = null;
let zoomChanged = false;
// PDF.js scale matching Page Width in the current layout; null when unknown.
let pageWidthScale = null;
// File version of the loaded PDF, sent with every annotation change.
let loadedVersion = null;
// Page Width scale to keep across a reload that follows an annotation change.
let reloadPageWidthScale = null;
let selectionTimer = null;
let selectionSnapshot = null;
let selectionButtonPressed = false;
let multiPageNotified = false;
// The highlight being written in the comment form, or null when it is closed.
let commentDraft = null;
let commentBusy = false;
// Document generation for which the comment list has been built.
let commentsGeneration = null;


async function api(path, options = {}) {
  const response = await fetch(`${API_ROOT}${path}`, {
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
    ...options,
  });

  if (!response.ok) {
    let message = `Request failed with status ${response.status}`;
    try {
      const payload = await response.json();
      message = payload.error || message;
    } catch (_error) {
      // The status message remains sufficient when no JSON body is available.
    }
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }

  return response.json();
}


function showToast(message) {
  clearTimeout(toastTimer);
  elements.toast.textContent = message;
  elements.toast.hidden = false;
  toastTimer = setTimeout(() => {
    elements.toast.hidden = true;
  }, 4500);
}


function formatBytes(bytes) {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}


function documentDisplayName(documentRecord) {
  return documentRecord.name.replace(/\.pdf$/i, "");
}


function createMark(className) {
  const mark = document.createElement("span");
  mark.className = className;
  mark.textContent = "PDF";
  mark.setAttribute("aria-hidden", "true");
  return mark;
}


function renderContinue(currentDocumentId) {
  const documentRecord = documents.find((item) => item.id === currentDocumentId);
  if (!documentRecord) {
    elements.continueSection.hidden = true;
    elements.continueButton.replaceChildren();
    return;
  }

  const copy = document.createElement("span");
  const title = document.createElement("strong");
  const meta = document.createElement("span");
  const action = document.createElement("span");
  copy.className = "continue-copy";
  title.className = "continue-title";
  meta.className = "continue-meta";
  action.className = "continue-action";
  title.textContent = documentDisplayName(documentRecord);
  meta.textContent = documentRecord.lastPage
    ? `Resume at page ${documentRecord.lastPage}`
    : "Start reading";
  action.textContent = "Open";
  copy.append(title, meta);
  elements.continueButton.replaceChildren(createMark("continue-mark"), copy, action);
  elements.continueButton.onclick = () => navigateToDocument(documentRecord);
  elements.continueSection.hidden = false;
}


function selectLibraryRow(row) {
  selectedLibraryRow?.classList.remove("selected");
  selectedLibraryRow = row;
  selectedLibraryRow.classList.add("selected");
}


function bindLibraryRow(row, activate) {
  let pointerType = "";
  row.addEventListener("pointerdown", (event) => {
    pointerType = event.pointerType;
  });
  row.addEventListener("click", (event) => {
    if (event.detail === 0 || (pointerType && pointerType !== "mouse")) {
      activate();
    } else {
      selectLibraryRow(row);
    }
    pointerType = "";
  });
  row.addEventListener("dblclick", (event) => {
    event.preventDefault();
    activate();
  });
}


function createLibraryDetails(...values) {
  const details = document.createElement("span");
  details.className = "library-row-details";
  for (const { className, value } of values) {
    const field = document.createElement("span");
    field.className = `library-row-value ${className}`;
    field.textContent = value;
    details.append(field);
  }
  return details;
}


function renderBreadcrumbs() {
  elements.breadcrumbs.replaceChildren();
  const parts = currentFolder ? currentFolder.split("/") : [];
  const locations = [{ label: "Magazines", path: "" }];
  let accumulated = "";
  for (const part of parts) {
    accumulated = accumulated ? `${accumulated}/${part}` : part;
    locations.push({ label: part, path: accumulated });
  }

  locations.forEach((location, index) => {
    if (index > 0) {
      const separator = document.createElement("span");
      separator.className = "breadcrumb-separator";
      separator.textContent = "/";
      elements.breadcrumbs.append(separator);
    }
    const button = document.createElement("button");
    button.type = "button";
    button.className = "breadcrumb-button";
    button.textContent = location.label;
    button.addEventListener("click", () => {
      currentFolder = location.path;
      elements.librarySearch.value = "";
      renderLibraryGrid();
    });
    elements.breadcrumbs.append(button);
  });
}


function createDocumentCard(documentRecord, showPath = false) {
  const button = document.createElement("button");
  const copy = document.createElement("span");
  const title = document.createElement("strong");
  const path = document.createElement("span");
  button.type = "button";
  button.className = "library-row document-row";
  button.title = "Double-click to open";
  copy.className = "document-copy";
  title.className = "document-title";
  path.className = "document-path";
  title.textContent = documentDisplayName(documentRecord);
  path.textContent = showPath && documentRecord.folder ? documentRecord.folder : "";
  path.hidden = !path.textContent;
  copy.append(title, path);
  button.append(
    createMark("document-mark"),
    copy,
    createLibraryDetails(
      { className: "document-size", value: formatBytes(documentRecord.size) },
      {
        className: "document-progress",
        value: documentRecord.lastPage ? `Page ${documentRecord.lastPage}` : "Not started",
      }
    )
  );
  bindLibraryRow(button, () => navigateToDocument(documentRecord));
  return button;
}


function createFolderCard(name, path, count) {
  const button = document.createElement("button");
  const icon = document.createElement("span");
  const copy = document.createElement("span");
  const title = document.createElement("strong");
  button.type = "button";
  button.className = "library-row folder-row";
  button.title = "Double-click to open";
  icon.className = "folder-icon";
  icon.setAttribute("aria-hidden", "true");
  copy.className = "folder-copy";
  title.className = "folder-title";
  title.textContent = name;
  copy.append(title);
  button.append(
    icon,
    copy,
    createLibraryDetails(
      { className: "folder-size", value: "" },
      {
        className: "folder-count",
        value: `${count} ${count === 1 ? "magazine" : "magazines"}`,
      }
    )
  );
  bindLibraryRow(button, () => {
    currentFolder = path;
    renderLibraryGrid();
  });
  return button;
}


function sortDocuments(items) {
  if (elements.librarySort.value === "recent") {
    return [...items].sort((left, right) => {
      const leftTime = left.lastReadAt || "";
      const rightTime = right.lastReadAt || "";
      return rightTime.localeCompare(leftTime) || left.name.localeCompare(right.name);
    });
  }
  return [...items].sort((left, right) =>
    left.name.localeCompare(right.name, undefined, { sensitivity: "base" })
  );
}


function renderLibraryGrid() {
  const query = elements.librarySearch.value.trim().toLocaleLowerCase();
  elements.libraryGrid.replaceChildren();
  selectedLibraryRow = null;

  if (query) {
    const matches = sortDocuments(
      documents.filter((item) => item.path.toLocaleLowerCase().includes(query))
    );
    for (const documentRecord of matches) {
      elements.libraryGrid.append(createDocumentCard(documentRecord, true));
    }
    elements.libraryListHeading.hidden = matches.length === 0;
    elements.libraryGrid.hidden = matches.length === 0;
    elements.emptyLibrary.hidden = matches.length > 0;
    renderBreadcrumbs();
    return;
  }

  const prefix = currentFolder ? `${currentFolder}/` : "";
  const directDocuments = [];
  const folders = new Map();

  for (const documentRecord of documents) {
    if (!documentRecord.path.startsWith(prefix)) {
      continue;
    }
    const remainder = documentRecord.path.slice(prefix.length);
    const separatorIndex = remainder.indexOf("/");
    if (separatorIndex === -1) {
      directDocuments.push(documentRecord);
    } else {
      const folderName = remainder.slice(0, separatorIndex);
      const folderPath = prefix ? `${currentFolder}/${folderName}` : folderName;
      const existing = folders.get(folderName) || { path: folderPath, count: 0 };
      existing.count += 1;
      folders.set(folderName, existing);
    }
  }

  const sortedFolders = [...folders.entries()].sort(([left], [right]) =>
    left.localeCompare(right, undefined, { sensitivity: "base" })
  );
  for (const [name, folder] of sortedFolders) {
    elements.libraryGrid.append(createFolderCard(name, folder.path, folder.count));
  }
  for (const documentRecord of sortDocuments(directDocuments)) {
    elements.libraryGrid.append(createDocumentCard(documentRecord));
  }

  const hasItems = sortedFolders.length + directDocuments.length > 0;
  elements.libraryListHeading.hidden = !hasItems;
  elements.libraryGrid.hidden = !hasItems;
  elements.emptyLibrary.hidden = hasItems;
  renderBreadcrumbs();
}


async function loadLibrary({ autoOpen = false } = {}) {
  try {
    const payload = await api("/library");
    documents = payload.documents;
    mobileZoomPercent = payload.mobileZoomPercent ?? DEFAULT_MOBILE_ZOOM_PERCENT;
    elements.mobileZoom.value = String(mobileZoomPercent);
    renderContinue(payload.currentDocumentId);
    renderLibraryGrid();

    if (autoOpen) {
      const documentId = payload.currentDocumentId;
      const documentRecord = documents.find((item) => item.id === documentId);
      if (documentRecord) {
        await openDocument(documentRecord, { updateHistory: false });
        window.history.replaceState(
          { view: "reader", documentId: documentRecord.id },
          "",
          `/pdf-reader/?document=${encodeURIComponent(documentRecord.id)}`
        );
      } else {
        showLibrary({ updateHistory: false });
        window.history.replaceState({ view: "library" }, "", "/pdf-reader/");
      }
    }
  } catch (error) {
    showToast(`Library unavailable: ${error.message}`);
    showLibrary({ updateHistory: false });
  } finally {
    elements.appLoading.hidden = true;
  }
}


function showLibrary({ updateHistory = true } = {}) {
  elements.readerView.hidden = true;
  elements.libraryView.hidden = false;
  closeSidebar();
  closeCommentForm();
  hideSelectionButton();
  if (updateHistory) {
    window.history.pushState({ view: "library" }, "", "/pdf-reader/");
  }
  renderLibraryGrid();
}


function navigateToDocument(documentRecord) {
  openDocument(documentRecord, { updateHistory: true }).catch((error) => {
    showToast(`Magazine could not be opened: ${error.message}`);
    showLibrary({ updateHistory: false });
  });
}


async function closeCurrentDocument() {
  elements.closeDocument.disabled = true;
  try {
    documentGeneration += 1;
    await disposeCurrentDocument();
    await api("/current-document", {
      method: "PUT",
      body: JSON.stringify({ documentId: null }),
    });
    currentDocument = null;
    renderContinue(null);
    showLibrary({ updateHistory: false });
    window.history.replaceState({ view: "library" }, "", "/pdf-reader/");
    await loadLibrary();
  } catch (error) {
    showToast(`Magazine could not be closed: ${error.message}`);
    showLibrary({ updateHistory: false });
    window.history.replaceState({ view: "library" }, "", "/pdf-reader/");
    await loadLibrary();
  } finally {
    elements.closeDocument.disabled = false;
  }
}


async function disposeCurrentDocument({ savePosition = true } = {}) {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (savePosition) {
    await flushCapturedPosition();
  }
  pendingRestore = null;
  restoringPosition = false;
  lastKnownUpdate = null;
  lastLocalPosition = null;
  documentZoom = null;
  zoomChanged = false;
  pageWidthScale = null;
  loadedVersion = null;
  reloadPageWidthScale = null;
  hideSelectionButton();

  if (loadingTask) {
    try {
      await loadingTask.destroy();
    } catch (_error) {
      // A partially loaded document can already be destroyed.
    }
  }
  loadingTask = null;
  pdfDocument = null;
  pdfViewer.setDocument(null);
  linkService.setDocument(null);
  thumbnailObserver?.disconnect();
  thumbnailObserver = null;
  elements.thumbnailView.replaceChildren();
  elements.outlineView.replaceChildren();
  commentsGeneration = null;
  elements.commentsView.replaceChildren();
}


async function openDocument(
  documentRecord,
  { updateHistory = true, reload = false, savePosition = true } = {}
) {
  if (!reload && currentDocument?.id === documentRecord.id && pdfDocument) {
    elements.libraryView.hidden = true;
    elements.readerView.hidden = false;
    if (updateHistory) {
      window.history.pushState(
        { view: "reader", documentId: documentRecord.id },
        "",
        `/pdf-reader/?document=${encodeURIComponent(documentRecord.id)}`
      );
    }
    if (PLATFORM === "mobile" || pageWidthScale === null) {
      if (lastLocalPosition) {
        await restorePosition(lastLocalPosition);
      } else {
        await applyZoom(documentZoom);
      }
    }
    await synchronizeVisibleTab();
    return;
  }
  const generation = ++documentGeneration;
  if (!reload) {
    closeCommentForm();
  }
  // Saved zooms are relative to Page Width, which an open sidebar would narrow.
  const keptPageWidthScale = reload ? pageWidthScale : null;
  await disposeCurrentDocument({ savePosition });

  currentDocument = documentRecord;
  elements.libraryView.hidden = true;
  elements.readerView.hidden = false;
  elements.readerLoading.hidden = false;
  elements.readerLoadingText.textContent = reload ? "Updating comments" : "Opening magazine";
  elements.readerTitle.textContent = documentDisplayName(documentRecord);
  elements.readerTitle.title = documentRecord.path;
  const contentUrl = `/pdf-reader/content/${encodeURIComponent(documentRecord.id)}`;
  elements.downloadDocument.href = `${contentUrl}?download=1`;
  elements.downloadDocument.download = documentRecord.name;
  elements.pageNumber.value = "1";
  elements.pageCount.textContent = "/ 0";
  if (!reload) {
    elements.findInput.value = "";
  }
  elements.findStatus.textContent = "";
  elements.scaleMode.value = "page-width";

  if (updateHistory) {
    window.history.pushState(
      { view: "reader", documentId: documentRecord.id },
      "",
      `/pdf-reader/?document=${encodeURIComponent(documentRecord.id)}`
    );
  }

  const currentRequest = api("/current-document", {
    method: "PUT",
    body: JSON.stringify({ documentId: documentRecord.id }),
  });
  // Awaited below; this prevents an unhandled rejection if the state request fails.
  currentRequest.catch(() => {});

  // The state comes first: its version keeps a stale cached PDF from being used.
  const statePayload = await api(`/documents/${documentRecord.id}/state`);
  if (generation !== documentGeneration) {
    return;
  }
  const version = encodeURIComponent(statePayload.documentVersion);
  elements.downloadDocument.href = `${contentUrl}?v=${version}&download=1`;

  loadingTask = pdfjsLib.getDocument({
    url: `${contentUrl}?v=${version}`,
    cMapUrl: "/pdf-reader/vendor/pdfjs/cmaps/",
    cMapPacked: true,
    iccUrl: "/pdf-reader/vendor/pdfjs/iccs/",
    standardFontDataUrl: "/pdf-reader/vendor/pdfjs/standard_fonts/",
    wasmUrl: "/pdf-reader/vendor/pdfjs/wasm/",
  });

  const [loadedDocument] = await Promise.all([loadingTask.promise, currentRequest]);
  if (generation !== documentGeneration) {
    return;
  }

  pdfDocument = loadedDocument;
  loadedVersion = statePayload.documentVersion;
  reloadPageWidthScale = keptPageWidthScale;
  pendingRestore = statePayload.state || {
    pageNumber: 1,
    anchorX: 0.5,
    anchorY: 0,
    updatedAt: null,
  };
  lastKnownUpdate = pendingRestore.updatedAt;
  documentZoom = pendingRestore.zooms?.[PLATFORM] ?? null;
  zoomChanged = false;
  elements.pageNumber.max = String(pdfDocument.numPages);
  elements.pageCount.textContent = `/ ${pdfDocument.numPages}`;

  linkService.setDocument(pdfDocument, null);
  pdfViewer.setDocument(pdfDocument);
  renderThumbnails(pdfDocument, generation);
  renderOutline(pdfDocument, generation);
  renderComments();
}


async function reloadDocument({ savePosition = true } = {}) {
  // Outside the reader, the version check on reopening takes care of the reload.
  if (!currentDocument || elements.readerView.hidden) {
    return;
  }
  try {
    await openDocument(currentDocument, { updateHistory: false, reload: true, savePosition });
  } catch (error) {
    showToast(`Magazine could not be reloaded: ${error.message}`);
    showLibrary({ updateHistory: false });
  }
}


function waitForAnimationFrames(count = 1) {
  return new Promise((resolve) => {
    const advance = () => {
      if (count <= 0) {
        resolve();
        return;
      }
      count -= 1;
      requestAnimationFrame(advance);
    };
    advance();
  });
}


function isMobilePlatform() {
  if (navigator.userAgentData?.mobile) {
    return true;
  }
  const userAgent = navigator.userAgent || "";
  if (/Android|iPhone|iPad|iPod/i.test(userAgent)) {
    return true;
  }
  return navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
}


// Measured against the first page, so that saved ratios do not depend on which
// page is current in documents with mixed page sizes.
function measurePageWidthScale() {
  const firstPage = pdfViewer.getPageView(0);
  const currentPage = pdfViewer.getPageView(pdfViewer.currentPageNumber - 1);
  return (pdfViewer.currentScale * currentPage.width) / firstPage.width;
}


async function applyZoom(zoom) {
  pdfViewer.currentScaleValue = "page-width";
  await waitForAnimationFrames(2);
  if (elements.readerView.hidden) {
    // Page Width cannot be measured without a layout; reopening applies the zoom.
    pageWidthScale = null;
    return;
  }
  pageWidthScale = reloadPageWidthScale ?? measurePageWidthScale();
  reloadPageWidthScale = null;

  if (PRESET_SCALE_MODES.includes(zoom?.mode)) {
    if (zoom.mode !== "page-width") {
      pdfViewer.currentScaleValue = zoom.mode;
      await waitForAnimationFrames(2);
    }
    return;
  }
  if (!zoom && PLATFORM === "desktop") {
    return;
  }
  const ratio = zoom ? zoom.ratio : mobileZoomPercent / 100;
  const targetScale = clamp(pageWidthScale * ratio, MIN_READER_SCALE, MAX_READER_SCALE);
  pdfViewer.currentScaleValue = String(Math.round(targetScale * 100) / 100);
  await waitForAnimationFrames(2);
}


function currentZoom() {
  const scaleValue = pdfViewer.currentScaleValue;
  if (PRESET_SCALE_MODES.includes(scaleValue)) {
    return { mode: scaleValue };
  }
  const ratio = Math.min(MAX_ZOOM_RATIO, pdfViewer.currentScale / pageWidthScale);
  return { mode: "custom", ratio: Math.round(ratio * 10000) / 10000 };
}


// Only explicit zoom changes are recorded, which keeps documents on the platform
// default until zoomed and avoids rounding drift across restores.
function syncDocumentZoom() {
  if (zoomChanged && pageWidthScale > 0) {
    documentZoom = currentZoom();
    zoomChanged = false;
  }
}


function buildStatePayload(position) {
  syncDocumentZoom();
  const payload = { ...position, platform: PLATFORM };
  if (documentZoom) {
    payload.zoom = documentZoom;
  }
  return payload;
}


async function restorePosition(state) {
  if (!pdfDocument || !state) {
    return;
  }
  restoringPosition = true;
  clearTimeout(saveTimer);
  await applyZoom(documentZoom);
  const pageNumber = Math.min(pdfDocument.numPages, Math.max(1, state.pageNumber || 1));
  pdfViewer.currentPageNumber = pageNumber;
  await waitForAnimationFrames(3);

  const pageElement = elements.viewer.querySelector(
    `.page[data-page-number="${pageNumber}"]`
  );
  if (pageElement) {
    const containerRect = elements.viewerContainer.getBoundingClientRect();
    const pageRect = pageElement.getBoundingClientRect();
    const targetViewportY =
      containerRect.top + elements.viewerContainer.clientHeight * ANCHOR_VIEWPORT_RATIO;
    const targetViewportX =
      containerRect.left + elements.viewerContainer.clientWidth * 0.5;
    const actualY = pageRect.top + pageRect.height * clamp(state.anchorY ?? 0, 0, 1);
    const actualX = pageRect.left + pageRect.width * clamp(state.anchorX ?? 0.5, 0, 1);
    elements.viewerContainer.scrollTop += actualY - targetViewportY;
    elements.viewerContainer.scrollLeft += actualX - targetViewportX;
  }

  await waitForAnimationFrames(1);
  lastLocalPosition = {
    pageNumber,
    anchorX: clamp(state.anchorX ?? 0.5, 0, 1),
    anchorY: clamp(state.anchorY ?? 0, 0, 1),
  };
  updatePageControls(pageNumber);
  elements.readerLoading.hidden = true;
  restoringPosition = false;
  positionCommentOverlays();
}


function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}


function capturePosition() {
  if (!currentDocument || !pdfDocument || restoringPosition) {
    return null;
  }

  const containerRect = elements.viewerContainer.getBoundingClientRect();
  const anchorViewportY =
    containerRect.top + elements.viewerContainer.clientHeight * ANCHOR_VIEWPORT_RATIO;
  const anchorViewportX =
    containerRect.left + elements.viewerContainer.clientWidth * 0.5;
  const pageElements = [...elements.viewer.querySelectorAll(".page[data-page-number]")];
  let selectedPage = null;
  let nearestDistance = Number.POSITIVE_INFINITY;

  for (const pageElement of pageElements) {
    const rect = pageElement.getBoundingClientRect();
    if (rect.top <= anchorViewportY && rect.bottom >= anchorViewportY) {
      selectedPage = { pageElement, rect };
      break;
    }
    const distance = Math.min(
      Math.abs(rect.top - anchorViewportY),
      Math.abs(rect.bottom - anchorViewportY)
    );
    if (distance < nearestDistance) {
      nearestDistance = distance;
      selectedPage = { pageElement, rect };
    }
  }

  if (!selectedPage || selectedPage.rect.width <= 0 || selectedPage.rect.height <= 0) {
    return null;
  }

  const position = {
    pageNumber: Number(selectedPage.pageElement.dataset.pageNumber),
    anchorX: clamp(
      (anchorViewportX - selectedPage.rect.left) / selectedPage.rect.width,
      0,
      1
    ),
    anchorY: clamp(
      (anchorViewportY - selectedPage.rect.top) / selectedPage.rect.height,
      0,
      1
    ),
  };
  lastLocalPosition = position;
  return position;
}


function updatePageControls(pageNumber) {
  elements.pageNumber.value = String(pageNumber);
  elements.previousPage.disabled = pageNumber <= 1;
  elements.nextPage.disabled = !pdfDocument || pageNumber >= pdfDocument.numPages;
  highlightCurrentThumbnail(pageNumber);
}


function queueCapturedPosition(delay = SAVE_DELAY_MS) {
  if (restoringPosition || !currentDocument) {
    return;
  }
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const position = capturePosition();
    if (position) {
      enqueueSave(buildStatePayload(position));
    }
  }, delay);
}


function enqueueSave(payload) {
  if (!currentDocument) {
    return;
  }
  pendingSave = { documentId: currentDocument.id, payload };
  if (!saveLoop) {
    saveLoop = runSaveLoop();
  }
}


async function runSaveLoop() {
  while (pendingSave) {
    const save = pendingSave;
    pendingSave = null;
    try {
      const payload = await api(`/documents/${save.documentId}/state`, {
        method: "PUT",
        body: JSON.stringify(save.payload),
      });
      lastKnownUpdate = payload.state.updatedAt;
      const documentRecord = documents.find((item) => item.id === save.documentId);
      if (documentRecord) {
        documentRecord.lastPage = payload.state.pageNumber;
        documentRecord.lastReadAt = payload.state.updatedAt;
      }
    } catch (error) {
      showToast(`Reading position was not saved: ${error.message}`);
    }
  }
  saveLoop = null;
}


async function flushCapturedPosition() {
  clearTimeout(saveTimer);
  saveTimer = null;
  const position = capturePosition();
  if (position) {
    enqueueSave(buildStatePayload(position));
  }
  if (saveLoop) {
    await saveLoop;
  }
}


function saveForPageExit() {
  clearTimeout(saveTimer);
  saveTimer = null;
  const position = capturePosition();
  if (!position || !currentDocument) {
    return;
  }
  fetch(`${API_ROOT}/documents/${currentDocument.id}/state`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(buildStatePayload(position)),
    keepalive: true,
  }).catch(() => {});
}


async function synchronizeVisibleTab() {
  if (!currentDocument || !pdfDocument || restoringPosition || pendingSave || saveLoop) {
    return;
  }
  // An annotation request reloads the PDF itself.
  if (commentBusy) {
    return;
  }
  try {
    const payload = await api(`/documents/${currentDocument.id}/state`);
    // Comments added from another tab or device change the file.
    if (loadedVersion && payload.documentVersion !== loadedVersion) {
      // The saved position may be newer than the one shown here, so it is kept.
      await reloadDocument({ savePosition: false });
      return;
    }
    const remote = payload.state;
    if (remote?.updatedAt && remote.updatedAt !== lastKnownUpdate) {
      lastKnownUpdate = remote.updatedAt;
      documentZoom = remote.zooms?.[PLATFORM] ?? null;
      zoomChanged = false;
      await restorePosition(remote);
    }
  } catch (error) {
    showToast(`Reading position could not be synchronized: ${error.message}`);
  }
}


function setSidebar(open) {
  elements.readerSidebar.hidden = !open;
  elements.sidebarScrim.hidden = !open;
  elements.readerBody.classList.toggle("sidebar-open", open);
  elements.toggleSidebar.setAttribute("aria-expanded", String(open));
}


function closeSidebar() {
  setSidebar(false);
}


function selectSidebarTab(tab) {
  const tabs = {
    thumbnails: [elements.thumbnailsTab, elements.thumbnailPanel],
    outline: [elements.outlineTab, elements.outlinePanel],
    comments: [elements.commentsTab, elements.commentsPanel],
  };
  for (const [name, [button, panel]] of Object.entries(tabs)) {
    button.classList.toggle("active", name === tab);
    button.setAttribute("aria-selected", String(name === tab));
    panel.hidden = name !== tab;
  }
  renderComments();
}


function closeSidebarOnNarrowScreen() {
  if (window.matchMedia("(max-width: 900px)").matches) {
    closeSidebar();
  }
}


// Position of a rectangle of a page, in the scrolled content of the viewer.
function pageRectToContainer(pageNumber, rect) {
  const pageElement = elements.viewer.querySelector(`.page[data-page-number="${pageNumber}"]`);
  if (!pageElement) {
    return null;
  }
  const container = elements.viewerContainer;
  const containerRect = container.getBoundingClientRect();
  const pageRect = pageElement.getBoundingClientRect();
  return {
    left: pageRect.left - containerRect.left + container.scrollLeft + rect.x * pageRect.width,
    top: pageRect.top - containerRect.top + container.scrollTop + rect.y * pageRect.height,
    width: rect.width * pageRect.width,
    height: rect.height * pageRect.height,
  };
}


function positionSelectionButton() {
  if (!selectionSnapshot) {
    return;
  }
  const { pageNumber, rects } = selectionSnapshot;
  const last = pageRectToContainer(pageNumber, rects[rects.length - 1]);
  const first = pageRectToContainer(pageNumber, rects[0]);
  if (!last || !first) {
    return;
  }
  const button = elements.commentSelectionButton;
  const container = elements.viewerContainer;
  // Touch selections have handles, and possibly a native menu, below the text.
  const gap = PLATFORM === "mobile" ? 34 : 6;
  let top = last.top + last.height + gap;
  if (top + button.offsetHeight > container.scrollTop + container.clientHeight) {
    top = first.top - button.offsetHeight - gap;
  }
  const minimumLeft = container.scrollLeft + 8;
  const maximumLeft = container.scrollLeft + container.clientWidth - button.offsetWidth - 8;
  const centered = last.left + (last.width - button.offsetWidth) / 2;
  button.style.left = `${clamp(centered, minimumLeft, Math.max(minimumLeft, maximumLeft))}px`;
  button.style.top = `${Math.max(0, top)}px`;
}


function drawCommentPreview() {
  elements.viewerContainer
    .querySelectorAll(".comment-preview")
    .forEach((preview) => preview.remove());
  if (!commentDraft?.rects || !pdfDocument) {
    return;
  }
  for (const rect of commentDraft.rects) {
    const box = pageRectToContainer(commentDraft.pageNumber, rect);
    if (!box) {
      return;
    }
    const preview = document.createElement("div");
    preview.className = "comment-preview";
    for (const [property, value] of Object.entries(box)) {
      preview.style[property] = `${value}px`;
    }
    elements.viewerContainer.append(preview);
  }
}


function positionCommentOverlays() {
  positionSelectionButton();
  drawCommentPreview();
}


function hideSelectionButton() {
  clearTimeout(selectionTimer);
  selectionSnapshot = null;
  selectionButtonPressed = false;
  elements.commentSelectionButton.hidden = true;
}


function updateSelection() {
  if (selectionButtonPressed || commentDraft) {
    return;
  }
  const snapshot =
    pdfDocument && !elements.readerView.hidden && !restoringPosition
      ? snapshotSelection(window.getSelection(), elements.viewer)
      : null;
  if (!snapshot) {
    multiPageNotified = false;
    hideSelectionButton();
    return;
  }
  if (snapshot.multiplePages) {
    hideSelectionButton();
    if (!multiPageNotified) {
      multiPageNotified = true;
      showToast("A comment can only cover text on a single page");
    }
    return;
  }
  selectionSnapshot = snapshot;
  elements.commentSelectionButton.hidden = false;
  positionSelectionButton();
}


function scheduleSelectionUpdate() {
  clearTimeout(selectionTimer);
  selectionTimer = setTimeout(updateSelection, SELECTION_DELAY_MS);
}


function updateKeyboardInset() {
  const viewport = window.visualViewport;
  const inset = viewport
    ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop)
    : 0;
  elements.commentForm.style.setProperty("--keyboard-inset", `${inset}px`);
}


function openCommentForm(draft) {
  // The form belongs to the request in flight until it has finished.
  if (commentBusy) {
    return;
  }
  commentDraft = draft;
  const editing = Boolean(draft.annotationId);
  elements.commentFormTitle.textContent = editing
    ? `Comment on page ${draft.pageNumber}`
    : "New comment";
  elements.commentQuote.textContent = draft.text;
  elements.commentQuote.hidden = !draft.text;
  elements.commentInput.value = draft.contents ?? "";
  elements.commentDelete.hidden = !editing;
  resetConfirmation(elements.commentDelete);
  elements.commentForm.hidden = false;
  hideSelectionButton();
  window.getSelection()?.removeAllRanges();
  updateKeyboardInset();
  drawCommentPreview();
  elements.commentInput.focus({ preventScroll: true });
}


function closeCommentForm() {
  commentDraft = null;
  elements.commentForm.hidden = true;
  elements.commentInput.blur();
  drawCommentPreview();
}


function setCommentBusy(busy) {
  commentBusy = busy;
  elements.commentSave.disabled = busy;
  elements.commentDelete.disabled = busy;
  elements.commentCancel.disabled = busy;
  elements.commentInput.readOnly = busy;
}


// Runs one annotation request, then reloads the PDF that it has changed.
async function changeAnnotation(request, { success, failure, closesForm }) {
  if (commentBusy || !currentDocument || !pdfDocument) {
    return;
  }
  const documentId = currentDocument.id;
  setCommentBusy(true);
  try {
    // A pending position save must not be lost to the reload.
    await flushCapturedPosition();
    const payload = await request(`/documents/${documentId}/annotations`);
    const documentRecord = documents.find((item) => item.id === documentId);
    if (documentRecord) {
      Object.assign(documentRecord, payload.document);
    }
    if (currentDocument?.id === documentId) {
      if (closesForm) {
        closeCommentForm();
      }
      showToast(success);
      await reloadDocument();
    }
  } catch (error) {
    if (error.status === 409 && currentDocument?.id === documentId) {
      // The form stays open, so that the text can be saved again.
      showToast("The PDF changed in the meantime and was reloaded. Try again.");
      await reloadDocument();
    } else {
      showToast(`${failure}: ${error.message}`);
    }
  } finally {
    setCommentBusy(false);
  }
}


async function saveComment() {
  const draft = commentDraft;
  if (!draft || !pdfDocument) {
    return;
  }
  const contents = elements.commentInput.value.trim();
  const body = { pageNumber: draft.pageNumber, contents, version: loadedVersion };
  if (!draft.annotationId) {
    const pageView = pdfViewer.getPageView(draft.pageNumber - 1);
    body.quadPoints = rectsToQuadPoints(draft.rects, pageView);
  }
  await changeAnnotation(
    (path) =>
      api(draft.annotationId ? `${path}/${draft.annotationId}` : path, {
        method: draft.annotationId ? "PATCH" : "POST",
        body: JSON.stringify(body),
      }),
    { success: "Comment saved", failure: "Comment was not saved", closesForm: true }
  );
}


async function deleteHighlight({ pageNumber, annotationId }) {
  const query = new URLSearchParams({ pageNumber, version: loadedVersion });
  await changeAnnotation(
    (path) => api(`${path}/${annotationId}?${query}`, { method: "DELETE" }),
    {
      success: "Highlight deleted",
      failure: "Highlight was not deleted",
      // A form opened for another highlight keeps its text.
      closesForm: commentDraft?.annotationId === annotationId,
    }
  );
}


function resetConfirmation(button) {
  clearTimeout(Number(button.dataset.confirmTimer));
  delete button.dataset.confirmTimer;
  button.textContent = "Delete";
  button.classList.remove("confirming");
}


// Deletion takes two clicks, which avoids a blocking browser dialog.
function bindDeleteButton(button, action) {
  button.addEventListener("click", () => {
    if (button.dataset.confirmTimer) {
      resetConfirmation(button);
      action();
      return;
    }
    button.textContent = "Confirm";
    button.classList.add("confirming");
    button.dataset.confirmTimer = String(
      setTimeout(() => resetConfirmation(button), CONFIRM_TIMEOUT_MS)
    );
  });
}


function goToHighlight(highlight) {
  const [left, , , top] = highlight.rect;
  pdfViewer.scrollPageIntoView({
    pageNumber: highlight.pageNumber,
    destArray: [null, { name: "XYZ" }, left - 20, top + 60, null],
  });
  queueCapturedPosition(150);
  closeSidebarOnNarrowScreen();
}


function createCommentItem(highlight) {
  const item = document.createElement("article");
  const jump = document.createElement("button");
  const page = document.createElement("span");
  const quote = document.createElement("span");
  const contents = document.createElement("span");
  item.className = "comment-item";
  jump.type = "button";
  jump.className = "comment-jump";
  page.className = "comment-item-page";
  quote.className = "comment-item-quote";
  contents.className = "comment-item-text";
  page.textContent = `Page ${highlight.pageNumber}`;
  quote.textContent = highlight.text;
  quote.hidden = !highlight.text;
  contents.textContent = highlight.contents;
  contents.hidden = !highlight.contents;
  jump.append(page, quote, contents);
  jump.addEventListener("click", () => goToHighlight(highlight));
  item.append(jump);

  if (highlight.editable) {
    const actions = document.createElement("div");
    const edit = document.createElement("button");
    const remove = document.createElement("button");
    actions.className = "comment-item-actions";
    edit.type = "button";
    edit.textContent = "Edit";
    remove.type = "button";
    remove.className = "comment-delete";
    remove.textContent = "Delete";
    edit.addEventListener("click", () => {
      goToHighlight(highlight);
      openCommentForm({
        pageNumber: highlight.pageNumber,
        annotationId: highlight.id,
        text: highlight.text,
        contents: highlight.contents,
      });
    });
    bindDeleteButton(remove, () =>
      deleteHighlight({ pageNumber: highlight.pageNumber, annotationId: highlight.id })
    );
    actions.append(edit, remove);
    item.append(actions);
  }
  return item;
}


function showCommentsMessage(message) {
  const paragraph = document.createElement("p");
  paragraph.className = "outline-empty";
  paragraph.textContent = message;
  elements.commentsView.replaceChildren(paragraph);
}


// Built when the tab is first shown, since it reads the annotations of every page.
async function renderComments() {
  const generation = documentGeneration;
  if (
    !pdfDocument ||
    elements.readerSidebar.hidden ||
    elements.commentsPanel.hidden ||
    commentsGeneration === generation
  ) {
    return;
  }
  commentsGeneration = generation;
  showCommentsMessage("Loading comments");
  try {
    const highlights = await collectHighlights(
      pdfDocument,
      () => generation !== documentGeneration
    );
    if (!highlights) {
      return;
    }
    if (!highlights.length) {
      showCommentsMessage("Select text in the PDF to add a comment.");
      return;
    }
    elements.commentsView.replaceChildren(...highlights.map(createCommentItem));
  } catch (error) {
    if (generation === documentGeneration) {
      commentsGeneration = null;
      showCommentsMessage(`Comments could not be read: ${error.message}`);
    }
  }
}


async function renderThumbnail(pageNumber, canvas, generation) {
  if (!pdfDocument || generation !== documentGeneration || canvas.dataset.rendered) {
    return;
  }
  canvas.dataset.rendered = "pending";
  try {
    const page = await pdfDocument.getPage(pageNumber);
    if (generation !== documentGeneration) {
      return;
    }
    const initialViewport = page.getViewport({ scale: 1 });
    const cssScale = 138 / initialViewport.width;
    const viewport = page.getViewport({ scale: cssScale });
    const outputScale = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.floor(viewport.width * outputScale);
    canvas.height = Math.floor(viewport.height * outputScale);
    canvas.style.width = `${Math.floor(viewport.width)}px`;
    canvas.style.height = `${Math.floor(viewport.height)}px`;
    await page.render({
      canvasContext: canvas.getContext("2d", { alpha: false }),
      viewport,
      transform: outputScale === 1 ? null : [outputScale, 0, 0, outputScale, 0, 0],
    }).promise;
    canvas.dataset.rendered = "true";
  } catch (_error) {
    delete canvas.dataset.rendered;
  }
}


function renderThumbnails(loadedDocument, generation) {
  elements.thumbnailView.replaceChildren();
  thumbnailObserver?.disconnect();

  thumbnailObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) {
          continue;
        }
        const canvas = entry.target.querySelector("canvas");
        const pageNumber = Number(entry.target.dataset.pageNumber);
        thumbnailObserver.unobserve(entry.target);
        renderThumbnail(pageNumber, canvas, generation);
      }
    },
    { root: elements.thumbnailPanel, rootMargin: "320px 0px" }
  );

  const fragment = document.createDocumentFragment();
  for (let pageNumber = 1; pageNumber <= loadedDocument.numPages; pageNumber += 1) {
    const button = document.createElement("button");
    const canvas = document.createElement("canvas");
    const label = document.createElement("span");
    button.type = "button";
    button.className = "thumbnail-button";
    button.dataset.pageNumber = String(pageNumber);
    button.setAttribute("aria-label", `Open page ${pageNumber}`);
    canvas.setAttribute("aria-hidden", "true");
    label.textContent = String(pageNumber);
    button.append(canvas, label);
    button.addEventListener("click", () => {
      pdfViewer.currentPageNumber = pageNumber;
      queueCapturedPosition(150);
      closeSidebarOnNarrowScreen();
    });
    fragment.append(button);
    thumbnailObserver.observe(button);
  }
  elements.thumbnailView.append(fragment);
}


function highlightCurrentThumbnail(pageNumber) {
  const previous = elements.thumbnailView.querySelector(".thumbnail-button.current");
  previous?.classList.remove("current");
  const current = elements.thumbnailView.querySelector(
    `.thumbnail-button[data-page-number="${pageNumber}"]`
  );
  current?.classList.add("current");
  if (!elements.readerSidebar.hidden && !elements.thumbnailPanel.hidden) {
    current?.scrollIntoView({ block: "nearest" });
  }
}


async function renderOutline(loadedDocument, generation) {
  const outline = await loadedDocument.getOutline();
  if (generation !== documentGeneration) {
    return;
  }
  elements.outlineView.replaceChildren();
  if (!outline?.length) {
    const empty = document.createElement("p");
    empty.className = "outline-empty";
    empty.textContent = "No outline is included in this PDF.";
    elements.outlineView.append(empty);
    return;
  }

  const buildList = (items, root = false) => {
    const list = document.createElement("ul");
    list.className = root ? "outline-list root-list" : "outline-list";
    for (const item of items) {
      const listItem = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "outline-item-button";
      button.textContent = item.title || "Untitled section";
      button.addEventListener("click", async () => {
        if (item.dest) {
          await linkService.goToDestination(item.dest);
          queueCapturedPosition(150);
          closeSidebarOnNarrowScreen();
        }
      });
      listItem.append(button);
      if (item.items?.length) {
        listItem.append(buildList(item.items));
      }
      list.append(listItem);
    }
    return list;
  };

  elements.outlineView.append(buildList(outline, true));
}


function runFind({ previous = false, again = false } = {}) {
  const query = elements.findInput.value;
  if (!query) {
    elements.findStatus.textContent = "";
    return;
  }
  eventBus.dispatch("find", {
    source: window,
    type: again ? "again" : "",
    query,
    phraseSearch: true,
    caseSensitive: false,
    entireWord: false,
    highlightAll: true,
    findPrevious: previous,
    matchDiacritics: true,
  });
}


function setCustomScale(multiplier) {
  if (!pdfDocument || !pdfViewer.currentScale) {
    return;
  }
  const scale = clamp(
    pdfViewer.currentScale * multiplier,
    MIN_READER_SCALE,
    MAX_READER_SCALE
  );
  pdfViewer.currentScaleValue = String(Math.round(scale * 100) / 100);
  elements.scaleMode.value = "custom";
  zoomChanged = true;
  queueCapturedPosition(250);
}


function accumulateScaleFactor(previousScale, factor, source) {
  let unusedFactor = source === "touch" ? touchUnusedFactor : wheelUnusedFactor;
  if ((unusedFactor > 1 && factor < 1) || (unusedFactor < 1 && factor > 1)) {
    unusedFactor = 1;
  }

  const accumulatedFactor =
    Math.floor(previousScale * factor * unusedFactor * 100) / (100 * previousScale);
  if (!Number.isFinite(accumulatedFactor) || accumulatedFactor <= 0) {
    return 1;
  }

  if (source === "touch") {
    touchUnusedFactor = factor / accumulatedFactor;
  } else {
    wheelUnusedFactor = factor / accumulatedFactor;
  }
  return accumulatedFactor;
}


function applyGestureScale(scaleFactor, origin) {
  if (!pdfDocument || !pdfViewer.currentScale || scaleFactor <= 0) {
    return;
  }
  const targetScale = clamp(
    pdfViewer.currentScale * scaleFactor,
    MIN_READER_SCALE,
    MAX_READER_SCALE
  );
  const boundedFactor = targetScale / pdfViewer.currentScale;
  if (Math.abs(boundedFactor - 1) < 0.0001) {
    return;
  }
  pdfViewer.updateScale({
    drawingDelay: ZOOM_DRAWING_DELAY_MS,
    scaleFactor: boundedFactor,
    origin,
  });
  elements.scaleMode.value = "custom";
  zoomChanged = true;
  queueCapturedPosition(ZOOM_DRAWING_DELAY_MS + 100);
}


function touchGeometry(touches) {
  const first = touches[0];
  const second = touches[1];
  return {
    distance: Math.hypot(second.clientX - first.clientX, second.clientY - first.clientY),
    origin: [(first.clientX + second.clientX) / 2, (first.clientY + second.clientY) / 2],
  };
}


function handleTouchStart(event) {
  if (!pdfDocument || elements.readerView.hidden || event.touches.length !== 2) {
    return;
  }
  event.preventDefault();
  touchUnusedFactor = 1;
  touchPinch = touchGeometry(event.touches);
}


function handleTouchMove(event) {
  if (!touchPinch || event.touches.length !== 2) {
    return;
  }
  event.preventDefault();
  const geometry = touchGeometry(event.touches);
  if (geometry.distance <= 0 || touchPinch.distance <= 0) {
    return;
  }
  const factor = accumulateScaleFactor(
    pdfViewer.currentScale,
    geometry.distance / touchPinch.distance,
    "touch"
  );
  touchPinch = geometry;
  applyGestureScale(factor, geometry.origin);
}


function handleTouchEnd(event) {
  if (!touchPinch || event.touches.length >= 2) {
    return;
  }
  if (event.cancelable) {
    event.preventDefault();
  }
  touchPinch = null;
  touchUnusedFactor = 1;
  pdfViewer.refresh();
  queueCapturedPosition(150);
}


function handleTrackpadPinch(event) {
  if (!event.ctrlKey || !pdfDocument || elements.readerView.hidden) {
    return;
  }
  event.preventDefault();
  const origin = [event.clientX, event.clientY];
  if (event.deltaMode === WheelEvent.DOM_DELTA_PIXEL) {
    const factor = accumulateScaleFactor(
      pdfViewer.currentScale,
      Math.exp(-event.deltaY / 100),
      "wheel"
    );
    applyGestureScale(factor, origin);
    return;
  }
  applyGestureScale(event.deltaY < 0 ? 1.1 : 1 / 1.1, origin);
}


eventBus.on("pagesinit", async () => {
  if (pendingRestore) {
    const restore = pendingRestore;
    pendingRestore = null;
    await restorePosition(restore);
  } else {
    await applyZoom(documentZoom);
    elements.readerLoading.hidden = true;
  }
});

eventBus.on("pagechanging", ({ pageNumber }) => {
  if (!lastLocalPosition) {
    updatePageControls(pageNumber);
  }
  queueCapturedPosition(250);
});

eventBus.on("updateviewarea", () => {
  const position = capturePosition();
  if (position) {
    updatePageControls(position.pageNumber);
  }
  queueCapturedPosition();
});

eventBus.on("scalechanging", ({ presetValue }) => {
  elements.scaleMode.value = PRESET_SCALE_MODES.includes(presetValue) ? presetValue : "custom";
  if (presetValue === "page-width" && !elements.readerView.hidden) {
    pageWidthScale = measurePageWidthScale();
  }
});

eventBus.on("updatefindmatchescount", ({ matchesCount }) => {
  if (!matchesCount?.total) {
    elements.findStatus.textContent = "No matches";
    return;
  }
  elements.findStatus.textContent = `${matchesCount.current || 0}/${matchesCount.total}`;
});

elements.librarySearch.addEventListener("input", renderLibraryGrid);
elements.librarySort.addEventListener("change", renderLibraryGrid);
elements.mobileZoom.addEventListener("change", async () => {
  const requestedPercent = Number(elements.mobileZoom.value);
  if (
    !Number.isInteger(requestedPercent) ||
    requestedPercent < MIN_MOBILE_ZOOM_PERCENT ||
    requestedPercent > MAX_MOBILE_ZOOM_PERCENT
  ) {
    elements.mobileZoom.value = String(mobileZoomPercent);
    showToast(
      `Mobile zoom must be between ${MIN_MOBILE_ZOOM_PERCENT}% and ${MAX_MOBILE_ZOOM_PERCENT}%`
    );
    return;
  }

  elements.mobileZoom.disabled = true;
  try {
    const payload = await api("/settings/mobile-zoom", {
      method: "PUT",
      body: JSON.stringify({ percent: requestedPercent }),
    });
    mobileZoomPercent = payload.mobileZoomPercent;
    elements.mobileZoom.value = String(mobileZoomPercent);
    showToast(`Mobile opening zoom saved at ${mobileZoomPercent}% of Page Width`);
  } catch (error) {
    elements.mobileZoom.value = String(mobileZoomPercent);
    showToast(`Mobile zoom was not saved: ${error.message}`);
  } finally {
    elements.mobileZoom.disabled = false;
  }
});
elements.refreshLibrary.addEventListener("click", async () => {
  elements.refreshLibrary.disabled = true;
  try {
    await loadLibrary();
  } finally {
    elements.refreshLibrary.disabled = false;
  }
});

elements.backToLibrary.addEventListener("click", async () => {
  await flushCapturedPosition();
  showLibrary();
  await loadLibrary();
});
elements.closeDocument.addEventListener("click", closeCurrentDocument);

elements.toggleSidebar.addEventListener("click", () => {
  setSidebar(elements.readerSidebar.hidden);
  renderComments();
});
elements.sidebarScrim.addEventListener("click", closeSidebar);
elements.thumbnailsTab.addEventListener("click", () => selectSidebarTab("thumbnails"));
elements.outlineTab.addEventListener("click", () => selectSidebarTab("outline"));
elements.commentsTab.addEventListener("click", () => selectSidebarTab("comments"));

elements.previousPage.addEventListener("click", () => {
  const displayedPage = Number.parseInt(elements.pageNumber.value, 10) || 1;
  if (pdfDocument && displayedPage > 1) {
    pdfViewer.currentPageNumber = displayedPage - 1;
  }
});
elements.nextPage.addEventListener("click", () => {
  const displayedPage = Number.parseInt(elements.pageNumber.value, 10) || 1;
  if (pdfDocument && displayedPage < pdfDocument.numPages) {
    pdfViewer.currentPageNumber = displayedPage + 1;
  }
});
function applyRequestedPage() {
  if (!pdfDocument) {
    return;
  }
  const requested = Number.parseInt(elements.pageNumber.value, 10);
  const page = clamp(Number.isFinite(requested) ? requested : 1, 1, pdfDocument.numPages);
  pdfViewer.currentPageNumber = page;
  elements.pageNumber.value = String(page);
}

elements.pageNumber.addEventListener("change", applyRequestedPage);
elements.pageNumber.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    applyRequestedPage();
    elements.viewerContainer.focus();
  }
});

elements.scaleMode.addEventListener("change", () => {
  if (elements.scaleMode.value !== "custom") {
    pdfViewer.currentScaleValue = elements.scaleMode.value;
    zoomChanged = true;
    queueCapturedPosition(250);
  }
});
elements.zoomOut.addEventListener("click", () => setCustomScale(1 / 1.1));
elements.zoomIn.addEventListener("click", () => setCustomScale(1.1));
elements.viewerContainer.addEventListener("wheel", handleTrackpadPinch, { passive: false });
elements.viewerContainer.addEventListener("touchstart", handleTouchStart, { passive: false });
elements.viewerContainer.addEventListener("touchmove", handleTouchMove, { passive: false });
elements.viewerContainer.addEventListener("touchend", handleTouchEnd, { passive: false });
elements.viewerContainer.addEventListener("touchcancel", handleTouchEnd, { passive: false });

elements.findForm.addEventListener("submit", (event) => {
  event.preventDefault();
  runFind({ again: true });
});
elements.findPrevious.addEventListener("click", () => runFind({ previous: true, again: true }));
elements.findInput.addEventListener("input", () => runFind());

document.addEventListener("selectionchange", scheduleSelectionUpdate);
// Keeps the selection while the button is pressed, and the button while the
// selection collapses, as happens on touch screens.
elements.commentSelectionButton.addEventListener("pointerdown", (event) => {
  event.preventDefault();
  selectionButtonPressed = true;
});
document.addEventListener("pointerup", () => {
  if (!selectionButtonPressed) {
    return;
  }
  setTimeout(() => {
    if (selectionButtonPressed) {
      selectionButtonPressed = false;
      scheduleSelectionUpdate();
    }
  }, 300);
});
elements.commentSelectionButton.addEventListener("pointercancel", () => {
  selectionButtonPressed = false;
  scheduleSelectionUpdate();
});
elements.commentSelectionButton.addEventListener("click", () => {
  if (selectionSnapshot) {
    openCommentForm({ ...selectionSnapshot });
  }
});

elements.commentForm.addEventListener("submit", (event) => {
  event.preventDefault();
  saveComment();
});
elements.commentForm.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !commentBusy) {
    event.preventDefault();
    closeCommentForm();
  } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    saveComment();
  }
});
elements.commentCancel.addEventListener("click", closeCommentForm);
bindDeleteButton(elements.commentDelete, () => {
  if (commentDraft?.annotationId) {
    deleteHighlight(commentDraft);
  }
});
window.visualViewport?.addEventListener("resize", updateKeyboardInset);
window.visualViewport?.addEventListener("scroll", updateKeyboardInset);
// Follows zoom, sidebar and window changes, which all move the pages.
const overlayObserver = new ResizeObserver(positionCommentOverlays);
overlayObserver.observe(elements.viewerContainer);
overlayObserver.observe(elements.viewer);

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    saveForPageExit();
  } else {
    synchronizeVisibleTab();
  }
});
window.addEventListener("pagehide", saveForPageExit);
window.addEventListener("resize", () => {
  if (!pdfDocument || pendingRestore || restoringPosition) {
    return;
  }
  // Record a pending zoom change against the Page Width of the previous layout.
  syncDocumentZoom();
  if (elements.readerView.hidden) {
    pageWidthScale = null;
    return;
  }
  const position = lastLocalPosition || capturePosition();
  if (!position) {
    return;
  }
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    restorePosition(position);
  }, 180);
});

window.addEventListener("popstate", async () => {
  const documentId = new URL(window.location.href).searchParams.get("document");
  if (!documentId) {
    await flushCapturedPosition();
    showLibrary({ updateHistory: false });
    return;
  }
  const documentRecord = documents.find((item) => item.id === documentId);
  if (documentRecord && currentDocument?.id !== documentRecord.id) {
    try {
      await openDocument(documentRecord, { updateHistory: false });
    } catch (error) {
      showToast(`Magazine could not be opened: ${error.message}`);
      showLibrary({ updateHistory: false });
    }
  } else if (documentRecord) {
    elements.libraryView.hidden = true;
    elements.readerView.hidden = false;
    if (pageWidthScale === null && lastLocalPosition) {
      await restorePosition(lastLocalPosition);
    }
    await synchronizeVisibleTab();
  }
});

loadLibrary({ autoOpen: true });
