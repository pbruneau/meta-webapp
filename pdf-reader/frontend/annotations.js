// Selection geometry and highlight extraction. Rectangles are stored as
// fractions of the page box, so that they survive scrolling and zooming.

// PDF.js ids of annotations stored as separate PDF objects, which can be edited.
const EDITABLE_ID = /^\d+R\d*$/;
// Text fragments of one line are merged when the gap is below this part of its height.
const MAX_LINE_GAP_RATIO = 0.6;


function selectedTextNodes(range) {
  const root = range.commonAncestorContainer;
  if (root.nodeType === Node.TEXT_NODE) {
    return [root];
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (range.intersectsNode(node)) {
      nodes.push(node);
    }
  }
  return nodes;
}


function swapAxes({ left, top, right, bottom }) {
  return { left: top, top: left, right: bottom, bottom: right };
}


function mergeHorizontalRects(rects) {
  const lines = [];
  for (const rect of [...rects].sort((a, b) => a.top - b.top || a.left - b.left)) {
    const line = lines.find((candidate) => {
      const overlap = Math.min(candidate.bottom, rect.bottom) - Math.max(candidate.top, rect.top);
      const tallest = Math.max(candidate.bottom - candidate.top, rect.bottom - rect.top);
      const shortest = Math.min(candidate.bottom - candidate.top, rect.bottom - rect.top);
      const gap = Math.max(candidate.left, rect.left) - Math.min(candidate.right, rect.right);
      return overlap >= tallest / 2 && gap <= shortest * MAX_LINE_GAP_RATIO;
    });
    if (line) {
      line.left = Math.min(line.left, rect.left);
      line.top = Math.min(line.top, rect.top);
      line.right = Math.max(line.right, rect.right);
      line.bottom = Math.max(line.bottom, rect.bottom);
    } else {
      lines.push({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
    }
  }
  return lines;
}


// Rotated pages and vertical text lay lines out as columns, which are merged with
// swapped axes. Merging them as rows would cover text outside the selection.
function mergeLineRects(rects) {
  const boxes = rects.map(({ left, top, right, bottom }) => ({ left, top, right, bottom }));
  const vertical =
    boxes.reduce((sum, box) => sum + box.bottom - box.top, 0) >
    boxes.reduce((sum, box) => sum + box.right - box.left, 0);
  return vertical
    ? mergeHorizontalRects(boxes.map(swapAxes)).map(swapAxes)
    : mergeHorizontalRects(boxes);
}


// Returns null without selected page text, { multiplePages: true } for a
// selection across pages, and otherwise { pageNumber, text, rects }.
export function snapshotSelection(selection, viewerElement) {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return null;
  }
  const range = selection.getRangeAt(0);
  const clientRects = [];
  let pageElement = null;

  for (const node of selectedTextNodes(range)) {
    const textLayer = node.parentElement?.closest(".textLayer");
    if (!textLayer || !viewerElement.contains(textLayer)) {
      continue;
    }
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : node.length;
    if (end <= start || !node.data.slice(start, end).trim()) {
      continue;
    }
    const page = textLayer.closest(".page");
    if (pageElement && page !== pageElement) {
      return { multiplePages: true };
    }
    pageElement = page;
    const textRange = document.createRange();
    textRange.setStart(node, start);
    textRange.setEnd(node, end);
    clientRects.push(
      ...[...textRange.getClientRects()].filter((rect) => rect.width >= 1 && rect.height >= 1)
    );
  }

  if (!pageElement || !clientRects.length) {
    return null;
  }
  const pageRect = pageElement.getBoundingClientRect();
  const fraction = (value) => Math.min(1, Math.max(0, value));
  const rects = mergeLineRects(clientRects)
    .map((line) => {
      const x = fraction((line.left - pageRect.left) / pageRect.width);
      const y = fraction((line.top - pageRect.top) / pageRect.height);
      return {
        x,
        y,
        width: fraction((line.right - pageRect.left) / pageRect.width) - x,
        height: fraction((line.bottom - pageRect.top) / pageRect.height) - y,
      };
    })
    .filter((rect) => rect.width > 0 && rect.height > 0);

  if (!rects.length) {
    return null;
  }
  return {
    pageNumber: Number(pageElement.dataset.pageNumber),
    text: selection.toString().replace(/\s+/g, " ").trim(),
    rects,
  };
}


// Converts page fractions to PDF user space, including rotation and crop offsets.
export function rectsToQuadPoints(rects, pageView) {
  const { viewport } = pageView;
  return rects.map(({ x, y, width, height }) => {
    const corners = [
      [x, y],
      [x + width, y],
      [x, y + height],
      [x + width, y + height],
    ];
    return corners.flatMap(([cornerX, cornerY]) =>
      viewport
        .convertToPdfPoint(cornerX * viewport.width, cornerY * viewport.height)
        .map((value) => Math.round(value * 1000) / 1000)
    );
  });
}


// Returns null when isStale() reports that the document was closed or replaced.
export async function collectHighlights(pdfDocument, isStale) {
  const highlights = [];
  for (let pageNumber = 1; pageNumber <= pdfDocument.numPages; pageNumber += 1) {
    const page = await pdfDocument.getPage(pageNumber);
    const annotations = await page.getAnnotations();
    if (isStale()) {
      return null;
    }
    const found = annotations
      .filter((annotation) => annotation.subtype === "Highlight")
      .sort((a, b) => b.rect[3] - a.rect[3] || a.rect[0] - b.rect[0]);
    for (const annotation of found) {
      highlights.push({
        id: annotation.id,
        editable: EDITABLE_ID.test(annotation.id),
        pageNumber,
        contents: annotation.contentsObj?.str ?? "",
        text: (annotation.overlaidText ?? "").replace(/\s+/g, " ").trim(),
        rect: annotation.rect,
      });
    }
  }
  return highlights;
}
