// Continuous-scroll page viewer. Pages arrive as PNGs over telos:// (the
// webview never touches PDF bytes); fit modes derive the effective zoom from
// the container size; an IntersectionObserver tracks the current page.
import { t, useLocale } from "../i18n";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
  Bold,
  Circle,
  EyeOff,
  FileText,
  ImagePlus,
  Italic,
  MessageSquareText,
  Minus,
  Pencil,
  PenLine,
  Save,
  Square,
  Stamp,
  Strikethrough,
  Type,
  TypeOutline,
} from "lucide-react";
import EditOverlay from "./EditOverlay";
import FormLayer from "./FormLayer";
import MarkupLayer, { type MarkupStyle, type MarkupTool } from "./MarkupLayer";
import RedactLayer from "./RedactLayer";
import SignatureModal from "./SignatureModal";
import SearchBar from "./SearchBar";
import TextLayer from "./TextLayer";
import { commands, pageUrl, type CommentEntry } from "../telos";
import { prepareImage, type PreparedImage } from "../lib/imageTools";
import { useActiveDoc, useApp, type PendingPlacement } from "../store";

// Strong colours for markup (distinct from the softer sticky-note palette).
const MARKUP_COLORS: [number, number, number][] = [
  [229, 57, 53], // red
  [251, 192, 45], // yellow
  [67, 160, 71], // green
  [30, 136, 229], // blue
  [142, 36, 170], // purple
  [33, 33, 33], // near-black
];
const MARKUP_TOOLS: { id: MarkupTool; label: string; Icon: typeof Square }[] = [
  { id: "draw", label: "Draw (freehand)", Icon: Pencil },
  { id: "rect", label: "Rectangle", Icon: Square },
  { id: "ellipse", label: "Ellipse", Icon: Circle },
  { id: "line", label: "Line", Icon: Minus },
  { id: "arrow", label: "Arrow", Icon: ArrowUpRight },
  { id: "text", label: "Text box", Icon: Type },
];

const PT_TO_PX = 96 / 72;
const VIEWER_PADDING = 48;

/** A document point held still across a zoom change. */
interface ZoomAnchor {
  /** Document the anchor was measured in (from the DOM, not the store). */
  docKey: number;
  page: number;
  /** Fraction across / down that page. */
  fx: number;
  fy: number;
  /** Where the point sat, px from the viewer's top-left. */
  cx: number;
  cy: number;
}

/** The page point under (clientX, clientY) — or on the nearest page. */
function anchorAt(container: HTMLElement, clientX: number, clientY: number): ZoomAnchor | null {
  const wrap = container.querySelector<HTMLElement>(".pages-wrap");
  if (!wrap?.dataset.doc) return null;
  let best: { el: HTMLElement; r: DOMRect; d: number } | null = null;
  for (const el of container.querySelectorAll<HTMLElement>(".page-frame")) {
    const r = el.getBoundingClientRect();
    const d = clientY < r.top ? r.top - clientY : clientY > r.bottom ? clientY - r.bottom : 0;
    if (!best || d < best.d) best = { el, r, d };
    if (d === 0) break;
  }
  const page = Number(best?.el.parentElement?.dataset.page);
  if (!best || !Number.isFinite(page) || best.r.width === 0) return null;
  const c = container.getBoundingClientRect();
  return {
    docKey: Number(wrap.dataset.doc),
    page,
    fx: (clientX - best.r.left) / best.r.width,
    fy: (clientY - best.r.top) / best.r.height,
    cx: clientX - c.left,
    cy: clientY - c.top,
  };
}

export default function Viewer() {
  useLocale();
  const doc = useActiveDoc();
  const fitMode = useApp((s) => s.fitMode);
  const zoom = useApp((s) => s.zoom);
  const setEffectiveZoom = useApp((s) => s.setEffectiveZoom);
  const setCurrentPage = useApp((s) => s.setCurrentPage);
  const scrollRequest = useApp((s) => s.scrollRequest);
  const open = useApp((s) => s.open);
  const editMode = useApp((s) => s.editMode);
  const setEditMode = useApp((s) => s.setEditMode);
  const fillMode = useApp((s) => s.fillMode);
  const setFillMode = useApp((s) => s.setFillMode);
  const redactMode = useApp((s) => s.redactMode);
  const setRedactMode = useApp((s) => s.setRedactMode);
  const redactMarks = useApp((s) => s.redactMarks);
  const clearRedactMarks = useApp((s) => s.clearRedactMarks);
  const markupMode = useApp((s) => s.markupMode);
  const setMarkupMode = useApp((s) => s.setMarkupMode);
  const [redacting, setRedacting] = useState(false);
  // Markup tool + style (shared by the toolbar and every page's MarkupLayer).
  const [mTool, setMTool] = useState<MarkupTool>("draw");
  const [mColor, setMColor] = useState<[number, number, number]>(MARKUP_COLORS[0]);
  const [mFill, setMFill] = useState(false);
  const [mStroke, setMStroke] = useState(2);
  const [mSize, setMSize] = useState(16);
  const [mBold, setMBold] = useState(false);
  const [mItalic, setMItalic] = useState(false);
  const [mStrike, setMStrike] = useState(false);
  const markupStyle: MarkupStyle = {
    tool: mTool,
    color: mColor,
    fill: mFill,
    strokeWidth: mStroke,
    fontSize: mSize,
    bold: mBold,
    italic: mItalic,
    strike: mStrike,
  };
  const updateInfo = useApp((s) => s.updateInfo);
  const showToast = useApp((s) => s.showToast);
  const [signatureModal, setSignatureModal] = useState(false);
  const [placingSignature, setPlacingSignature] = useState<string | null>(null);
  const [stampMenu, setStampMenu] = useState(false);
  const [placingStamp, setPlacingStamp] = useState<{ text: string; rgb: [number, number, number] } | null>(null);
  const pendingPlacements = useApp((s) => s.pendingPlacements);
  const [committing, setCommitting] = useState(false);

  // Fill & Sign keys, for unsaved placements: ⌘Z removes the last one,
  // ⌘C / ⌘V copy the selected one onto the page in view (offset when it's
  // the same page), Delete removes it, Esc deselects. Leaving the mode
  // discards whatever wasn't saved. Capture phase so the document-history
  // undo doesn't also fire; stands aside while a dialog is open or a field
  // has focus, so typing and the signature editor keep their own keys.
  const [selectedPlacement, setSelectedPlacement] = useState<number | null>(null);
  const selectedRef = useRef<number | null>(null);
  selectedRef.current = selectedPlacement;
  const clipboard = useRef<{ p: PendingPlacement; pastes: number } | null>(null);
  useEffect(() => {
    if (!fillMode) {
      useApp.getState().clearPlacements();
      setSelectedPlacement(null);
      return;
    }
    const typing = () => {
      const el = document.activeElement as HTMLElement | null;
      return !!el && (["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) || el.isContentEditable);
    };
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector(".modal-overlay") || typing()) return;
      const app = useApp.getState();
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      const selected = app.pendingPlacements.find((p) => p.id === selectedRef.current) ?? null;
      const handled = () => {
        e.preventDefault();
        e.stopPropagation();
      };
      if (mod && !e.shiftKey && key === "z") {
        handled();
        app.undoPlacement();
      } else if (mod && key === "c" && selected && !window.getSelection()?.toString()) {
        handled();
        clipboard.current = { p: selected, pastes: 0 };
      } else if (mod && key === "v" && clipboard.current) {
        const d = app.docs.find((x) => x.info.id === app.activeId);
        if (!d) return;
        handled();
        const clip = clipboard.current;
        clip.pastes += 1;
        const page = d.currentPage;
        const [pw, ph] = d.info.sizes[page] ?? [612, 792];
        const off = page === clip.p.page && d.info.id === clip.p.docId ? 14 * clip.pastes : 0;
        const { id: _id, ...rest } = clip.p;
        const newId = app.addPlacement({
          ...rest,
          docId: d.info.id,
          page,
          x: Math.min(Math.max(0, clip.p.x + off), pw - 20),
          y: Math.min(Math.max(0, clip.p.y - off), ph - 20),
        });
        setSelectedPlacement(newId);
      } else if ((key === "delete" || key === "backspace") && selected) {
        handled();
        app.removePlacement(selected.id);
        setSelectedPlacement(null);
      } else if (key === "escape") {
        setSelectedPlacement(null);
      }
    };
    // Clicking anywhere but a placement deselects.
    const onDown = (e: PointerEvent) => {
      if (!(e.target as HTMLElement).closest?.(".pending-item")) setSelectedPlacement(null);
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onDown, true);
    };
  }, [fillMode]);
  const searchOpen = useApp((s) => s.searchOpen);
  const searchHits = useApp((s) => s.searchHits);
  const searchCurrent = useApp((s) => s.searchCurrent);
  const focusComment = useApp((s) => s.focusComment);
  // Edit PDF tool: pick objects (default), place text, draw, place an image.
  const [editTool, setEditTool] = useState<"select" | "text" | "draw" | "image">("select");
  const [placingImage, setPlacingImage] = useState<PreparedImage | null>(null);
  const [drawColor, setDrawColor] = useState<[number, number, number]>(MARKUP_COLORS[5]);
  const [drawWidth, setDrawWidth] = useState(2);
  const addingText = editTool === "text";
  const [comments, setComments] = useState<CommentEntry[]>([]);

  const containerRef = useRef<HTMLDivElement>(null);
  const [containerSize, setContainerSize] = useState<[number, number]>([0, 0]);

  useEffect(() => {
    if (!editMode) {
      setEditTool("select");
      setPlacingImage(null);
    }
  }, [editMode]);

  const chooseImage = async () => {
    try {
      const picked = await commands.pickImageData();
      if (!picked) return;
      setPlacingImage(await prepareImage(picked));
      setEditTool("image");
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e));
    }
  };

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    // Settle-debounced: live window resizing would otherwise re-layout and
    // re-render every visible page dozens of times per second.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ro = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => setContainerSize([el.clientWidth, el.clientHeight]), 120);
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      clearTimeout(timer);
    };
  }, []);

  // Trackpad pinch (reported as ctrlKey+wheel) and Cmd/Ctrl+wheel zoom.
  // During the gesture only a GPU transform on the page stack changes
  // (cheap), scaled around the point under the cursor; the real zoom — which
  // relays out and re-renders pages — is committed ~150ms after the gesture
  // settles. The commit keeps that same document point under the cursor
  // and drops the transform in the same frame as the new layout, so nothing
  // jumps (it used to snap back to the old scroll offset, then re-zoom).
  const pagesWrapRef = useRef<HTMLDivElement>(null);
  /** Document point to hold still across the next zoom change. */
  const zoomAnchor = useRef<ZoomAnchor | null>(null);
  const [zoomCommit, setZoomCommit] = useState(0);
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let pending = 1;
    let raf = 0;
    let commitTimer: ReturnType<typeof setTimeout> | undefined;
    let gesture: ZoomAnchor | null = null;
    const commit = () => {
      const s = useApp.getState();
      const current = s.fitMode === "custom" ? s.zoom : s.effectiveZoom;
      zoomAnchor.current = gesture;
      gesture = null;
      s.setZoomValue(current * pending);
      pending = 1;
      // Always re-render, even when the zoom was already at a limit, so the
      // layout effect clears the gesture transform.
      setZoomCommit((n) => n + 1);
    };
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const wrap = pagesWrapRef.current;
      if (!gesture && wrap) {
        gesture = anchorAt(el, e.clientX, e.clientY);
        const r = wrap.getBoundingClientRect();
        wrap.style.transformOrigin = `${e.clientX - r.left}px ${e.clientY - r.top}px`;
        // Own compositor layer for the gesture only: scaling is then a GPU
        // op, and no memory is held for it the rest of the time.
        wrap.style.willChange = "transform";
      }
      pending = Math.min(8, Math.max(0.1, pending * Math.exp(-e.deltaY * 0.005)));
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        if (wrap) wrap.style.transform = `scale(${pending})`;
      });
      clearTimeout(commitTimer);
      commitTimer = setTimeout(commit, 150);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
      cancelAnimationFrame(raf);
      clearTimeout(commitTimer);
    };
  }, []);

  // Drag-to-pan with the mouse (disabled in edit mode, where clicks select).
  // Move/up listeners attach only for the duration of a pan — a permanent
  // window mousemove handler taxes every pointer movement.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let last: [number, number] = [0, 0];
    const onMove = (e: MouseEvent) => {
      el.scrollLeft -= e.clientX - last[0];
      el.scrollTop -= e.clientY - last[1];
      last = [e.clientX, e.clientY];
    };
    const onUp = () => {
      el.classList.remove("panning");
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    const onDown = (e: MouseEvent) => {
      if (e.button !== 0 || useApp.getState().editMode || useApp.getState().markupMode) return;
      const target = e.target as HTMLElement;
      // Text-layer drags are selections, not pans.
      if (target.closest("button, input, textarea, .object-editor, .text-layer")) return;
      last = [e.clientX, e.clientY];
      el.classList.add("panning");
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    };
    el.addEventListener("mousedown", onDown);
    return () => {
      el.removeEventListener("mousedown", onDown);
      onUp();
    };
  }, []);

  // Comment markers: one fetch per document revision.
  const markerDocId = doc?.info.id;
  const markerRev = doc?.info.rev;
  useEffect(() => {
    setComments([]);
    if (markerDocId == null) return;
    let alive = true;
    commands.getComments(markerDocId).then(
      (list) => alive && setComments(list.filter((c) => c.bounds[2] > 0)),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [markerDocId, markerRev]);

  const commentsByPage = useMemo(() => {
    const map = new Map<number, CommentEntry[]>();
    for (const c of comments) {
      const list = map.get(c.pageIndex) ?? [];
      list.push(c);
      map.set(c.pageIndex, list);
    }
    return map;
  }, [comments]);

  // Rotation swaps the layout aspect for 90°/270°.
  const rotated = doc ? doc.viewRotation % 180 !== 0 : false;
  const layoutSizes = useMemo(() => {
    if (!doc) return [];
    return doc.info.sizes.map(([w, h]) => (rotated ? [h, w] : [w, h]) as [number, number]);
  }, [doc, rotated]);

  // Effective zoom from the fit mode, keyed to the widest page.
  const effectiveZoom = useMemo(() => {
    if (!doc || layoutSizes.length === 0) return 1;
    const [cw, ch] = containerSize;
    const maxW = Math.max(...layoutSizes.map(([w]) => w)) * PT_TO_PX;
    const maxH = Math.max(...layoutSizes.map(([, h]) => h)) * PT_TO_PX;
    switch (fitMode) {
      case "fit-width":
        return cw > 0 ? Math.max(0.1, (cw - VIEWER_PADDING) / maxW) : 1;
      case "fit-page":
        return cw > 0 && ch > 0
          ? Math.max(0.1, Math.min((cw - VIEWER_PADDING) / maxW, (ch - VIEWER_PADDING) / maxH))
          : 1;
      case "actual":
        return 1;
      default:
        return zoom;
    }
  }, [doc, layoutSizes, containerSize, fitMode, zoom]);

  useEffect(() => setEffectiveZoom(effectiveZoom), [effectiveZoom, setEffectiveZoom]);

  // Zoom changes that don't come from the wheel (rail buttons, fit modes,
  // window resizes) hold the viewport centre still. The anchor has to be
  // read from the OLD layout, i.e. during this render, before React commits.
  const laidOutZoom = useRef(effectiveZoom);
  // At the very top (a freshly opened file) it stays at the top instead.
  if (
    laidOutZoom.current !== effectiveZoom &&
    !zoomAnchor.current &&
    containerRef.current &&
    containerRef.current.scrollTop > 1 &&
    doc
  ) {
    const el = containerRef.current;
    const r = el.getBoundingClientRect();
    zoomAnchor.current = anchorAt(el, r.left + r.width / 2, r.top + r.height / 2);
  }
  const anchorDoc = doc?.info.id;
  useLayoutEffect(() => {
    const el = containerRef.current;
    const wrap = pagesWrapRef.current;
    const anchor = zoomAnchor.current;
    zoomAnchor.current = null;
    if (wrap) {
      wrap.style.transform = "";
      wrap.style.willChange = "";
    }
    if (el && anchor && anchor.docKey === anchorDoc) {
      const frame = el.querySelector<HTMLElement>(`.page-slot[data-page="${anchor.page}"] .page-frame`);
      if (frame) {
        const f = frame.getBoundingClientRect();
        const c = el.getBoundingClientRect();
        el.scrollLeft += f.left + anchor.fx * f.width - (c.left + anchor.cx);
        el.scrollTop += f.top + anchor.fy * f.height - (c.top + anchor.cy);
      }
    }
    laidOutZoom.current = effectiveZoom;
  }, [effectiveZoom, zoomCommit, anchorDoc]);

  // Current-page tracking.
  const docId = doc?.info.id;
  useEffect(() => {
    const container = containerRef.current;
    if (!container || docId == null) return;
    const ratios = new Map<number, number>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const idx = Number((entry.target as HTMLElement).dataset.page);
          ratios.set(idx, entry.intersectionRatio);
        }
        let best = 0;
        let bestRatio = -1;
        for (const [idx, ratio] of ratios) {
          if (ratio > bestRatio) {
            best = idx;
            bestRatio = ratio;
          }
        }
        if (bestRatio > 0) setCurrentPage(docId, best);
      },
      { root: container, threshold: [0, 0.25, 0.5, 0.75, 1] },
    );
    container.querySelectorAll(".page-slot").forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [docId, doc?.info.rev, doc?.info.pages, setCurrentPage]);

  // Scroll-to-page requests (from the page input / panels).
  useEffect(() => {
    if (!scrollRequest) return;
    containerRef.current
      ?.querySelector(`.page-slot[data-page="${scrollRequest.page}"]`)
      ?.scrollIntoView({ block: "start" });
  }, [scrollRequest]);

  const dpr = Math.min(window.devicePixelRatio || 1, 3);

  // Quantize render widths into geometric buckets (~30% apart) and let CSS
  // scale in between: continuous zoom stays responsive because the same
  // rendered bitmap is reused until the next bucket, instead of asking
  // PDFium for a fresh render on every wheel tick.
  const quantizeWidth = (px: number) => {
    const bucket = Math.round(Math.log(Math.max(px, 100) / 100) / Math.log(1.3));
    return Math.min(Math.round(100 * Math.pow(1.3, bucket)), 4096);
  };

  const openCb = useCallback(() => void open(), [open]);

  if (!doc) {
    return (
      <div className="viewer" ref={containerRef}>
        <div className="viewer-empty">
          <FileText size={48} strokeWidth={1} />
          <p>No document open</p>
          <button onClick={openCb}>Open a PDF</button>
        </div>
      </div>
    );
  }

  const editableHere = editMode && doc.info.editable && doc.viewRotation === 0;

  return (
    <>
      {searchOpen && <SearchBar />}
      {redactMode && (
        <div className="edit-toolbar">
          <span className="editor-hint">
            <EyeOff size={15} /> {t("Drag to mark regions · click a mark to remove")} ·{" "}
            {redactMarks.length} marked
          </span>
          <div className="spacer" />
          <button
            className="edit-tool danger"
            disabled={redactMarks.length === 0 || redacting}
            onClick={() => {
              const d = useApp.getState().docs.find((x) => x.info.id === useApp.getState().activeId);
              if (!d) return;
              setRedacting(true);
              void commands
                .redactDocument(
                  d.info.id,
                  redactMarks.map((m) => [m.page, m.x, m.y, m.w, m.h]),
                  d.info.title,
                )
                .then((next) => {
                  updateInfo(next);
                  clearRedactMarks();
                  showToast("Redactions applied — content permanently removed.");
                })
                .catch((e) => showToast(String(e)))
                .finally(() => setRedacting(false));
            }}
          >
            {redacting ? t("Applying…") : t("Apply redactions")}
          </button>
          <button
            className="edit-tool save-btn"
            onClick={() => void useApp.getState().save().finally(() => setRedactMode(false))}
          >
            <Save size={15} /> {t("Save")}
          </button>
        </div>
      )}
      {fillMode && (
        <div className="edit-toolbar">
          <button
            className={`edit-tool ${placingSignature ? "active" : ""}`}
            onClick={() => setSignatureModal(true)}
          >
            <PenLine size={15} /> {t("Add signature")}
          </button>
          <div className="tab-create">
            <button
              className={`edit-tool ${stampMenu || placingStamp ? "active" : ""}`}
              onClick={() => setStampMenu((v) => !v)}
            >
              <Stamp size={15} /> {t("Stamp")}
            </button>
            {stampMenu && (
              <div className="dropdown">
                {(
                  [
                    ["APPROVED", [22, 138, 61]],
                    ["REJECTED", [204, 44, 44]],
                    ["DRAFT", [120, 120, 124]],
                    ["CONFIDENTIAL", [204, 44, 44]],
                    ["SIGN HERE", [38, 97, 209]],
                    ["COMPLETED", [22, 138, 61]],
                  ] as [string, [number, number, number]][]
                ).map(([text, rgb]) => (
                  <button
                    key={text}
                    style={{ color: `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`, fontWeight: 700 }}
                    onClick={() => {
                      setStampMenu(false);
                      setPlacingStamp({ text, rgb });
                    }}
                  >
                    {text}
                  </button>
                ))}
              </div>
            )}
          </div>
          <span className="editor-hint">
            {placingSignature
              ? t("Click on the page to place your signature.")
              : placingStamp
                ? `Click on the page to place “${placingStamp.text}”.`
                : pendingPlacements.length > 0
                  ? t("Drag to move, corner to resize, top handle to rotate · click one, then ⌘C ⌘V to copy it · Delete removes it · Save bakes them in.")
                  : t("Type into fields, click checkboxes — values save into the form.")}
          </span>
          <div className="spacer" />
          <button
            className="edit-tool save-btn"
            disabled={committing}
            onClick={() => {
              setPlacingSignature(null);
              setPlacingStamp(null);
              setStampMenu(false);
              setCommitting(true);
              void (async () => {
                const app = useApp.getState();
                const pend = app.pendingPlacements.filter((p) => p.docId === doc.info.id);
                try {
                  for (const p of pend) {
                    const next =
                      p.kind === "signature"
                        ? await commands.placeImage(doc.info.id, p.page, p.x, p.y, p.widthPt ?? 150, p.dataUrl!, doc.info.title, p.rotation ?? 0)
                        : await commands.placeStamp(doc.info.id, p.page, p.x, p.y, p.text!, 28, p.rgb!, doc.info.title);
                    updateInfo(next, p.page);
                    useApp.setState((s) => ({
                      pendingPlacements: s.pendingPlacements.filter((x) => x.id !== p.id),
                    }));
                  }
                  app.logPlaced(
                    pend.map((p) => ({
                      docId: p.docId,
                      page: p.page,
                      kind: p.kind,
                      label: p.kind === "stamp" ? p.text ?? "Stamp" : "Signature",
                      time: Date.now(),
                    })),
                  );
                  await app.save();
                  setFillMode(false);
                } catch (e) {
                  showToast(String(e));
                } finally {
                  setCommitting(false);
                }
              })();
            }}
          >
            <Save size={15} /> {committing ? t("Saving…") : t("Save")}
          </button>
        </div>
      )}
      {signatureModal && (
        <SignatureModal
          onClose={() => setSignatureModal(false)}
          onUse={(dataUrl) => {
            setSignatureModal(false);
            setPlacingSignature(dataUrl);
          }}
        />
      )}
      {editMode && (
        <div className="edit-toolbar">
          <button
            className={`edit-tool ${editTool === "text" ? "active" : ""}`}
            onClick={() => setEditTool((v) => (v === "text" ? "select" : "text"))}
            disabled={!editableHere}
          >
            <TypeOutline size={15} /> {t("Add text")}
          </button>
          <button
            className={`edit-tool ${editTool === "draw" ? "active" : ""}`}
            onClick={() => setEditTool((v) => (v === "draw" ? "select" : "draw"))}
            disabled={!editableHere}
          >
            <Pencil size={15} /> {t("Draw")}
          </button>
          <button
            className={`edit-tool ${editTool === "image" ? "active" : ""}`}
            onClick={() => {
              if (editTool === "image") {
                setEditTool("select");
                setPlacingImage(null);
              } else void chooseImage();
            }}
            disabled={!editableHere}
          >
            <ImagePlus size={15} /> {t("Image")}
          </button>
          {editTool === "draw" && (
            <>
              <div className="swatch-row">
                {MARKUP_COLORS.map((c, ci) => (
                  <button
                    key={ci}
                    className={`swatch ${drawColor === c ? "on" : ""}`}
                    style={{ background: `rgb(${c[0]}, ${c[1]}, ${c[2]})` }}
                    title={t("Colour")}
                    onClick={() => setDrawColor(c)}
                  />
                ))}
              </div>
              <select title={t("Stroke width")} value={drawWidth} onChange={(e) => setDrawWidth(Number(e.target.value))}>
                {[1, 2, 3, 4, 6, 8].map((n) => (
                  <option key={n} value={n}>
                    {n} pt
                  </option>
                ))}
              </select>
            </>
          )}
          <span className="editor-hint">
            {doc.viewRotation !== 0
              ? t("Reset the view rotation to edit.")
              : editTool === "text"
                ? t("Click on the page to place the text.")
                : editTool === "draw"
                  ? t("Draw on the page — each stroke is added to the PDF.")
                  : editTool === "image"
                    ? t("Click on the page to place the image, then drag to move or a corner to resize.")
                    : t("Click any object on the current page to edit or delete it.")}
          </span>
          <div className="spacer" />
          <button
            className="edit-tool save-btn"
            onClick={() => void useApp.getState().save().finally(() => setEditMode(false))}
          >
            <Save size={15} /> {t("Save")}
          </button>
        </div>
      )}
      {markupMode && (
        <div className="edit-toolbar">
          {MARKUP_TOOLS.map(({ id, label, Icon }) => (
            <button
              key={id}
              className={`edit-tool ${mTool === id ? "active" : ""}`}
              title={label}
              onClick={() => setMTool(id)}
            >
              <Icon size={15} />
            </button>
          ))}
          <div className="swatch-row">
            {MARKUP_COLORS.map((c, ci) => (
              <button
                key={ci}
                className={`swatch ${mColor === c ? "on" : ""}`}
                style={{ background: `rgb(${c[0]}, ${c[1]}, ${c[2]})` }}
                title="Colour"
                onClick={() => setMColor(c)}
              />
            ))}
          </div>
          {mTool === "text" ? (
            <>
              <select
                title="Font size"
                value={mSize}
                onChange={(e) => setMSize(Number(e.target.value))}
              >
                {[10, 12, 14, 16, 20, 24, 32, 48].map((n) => (
                  <option key={n} value={n}>
                    {n} pt
                  </option>
                ))}
              </select>
              <button
                className={`edit-tool ${mBold ? "active" : ""}`}
                title="Bold"
                onClick={() => setMBold((v) => !v)}
              >
                <Bold size={15} />
              </button>
              <button
                className={`edit-tool ${mItalic ? "active" : ""}`}
                title="Italic"
                onClick={() => setMItalic((v) => !v)}
              >
                <Italic size={15} />
              </button>
              <button
                className={`edit-tool ${mStrike ? "active" : ""}`}
                title="Strikethrough"
                onClick={() => setMStrike((v) => !v)}
              >
                <Strikethrough size={15} />
              </button>
            </>
          ) : (
            <>
              <select
                title="Stroke width"
                value={mStroke}
                onChange={(e) => setMStroke(Number(e.target.value))}
              >
                {[1, 2, 3, 4, 6, 8].map((n) => (
                  <option key={n} value={n}>
                    {n} pt
                  </option>
                ))}
              </select>
              {(mTool === "rect" || mTool === "ellipse") && (
                <button
                  className={`edit-tool ${mFill ? "active" : ""}`}
                  onClick={() => setMFill((v) => !v)}
                >
                  {t("Fill")}
                </button>
              )}
            </>
          )}
          <span className="editor-hint">
            {doc.viewRotation !== 0
              ? t("Reset the view rotation to mark up.")
              : mTool === "text"
                ? t("Click on the page to place a text box.")
                : t("Drag on the page to draw — marks are baked into the PDF.")}
          </span>
          <div className="spacer" />
          <button
            className="edit-tool save-btn"
            onClick={() => void useApp.getState().save().finally(() => setMarkupMode(false))}
          >
            <Save size={15} /> {t("Save")}
          </button>
        </div>
      )}
      <div className="viewer" ref={containerRef}>
        <div className="pages-wrap" ref={pagesWrapRef} data-doc={doc.info.id}>
        {layoutSizes.map(([w, h], i) => {
          const cssW = Math.round(w * PT_TO_PX * effectiveZoom);
          const cssH = Math.round((h / w) * cssW);
          // The backend's width param applies before view rotation, so for
          // 90°/270° the pre-rotation width is this slot's height.
          const renderW = quantizeWidth((rotated ? cssH : cssW) * dpr);
          const distance = Math.abs(i - doc.currentPage);
          const nearViewport = distance <= 4;
          const isCurrent = i === doc.currentPage;
          return (
            <div key={`${doc.info.id}-${i}`} className="page-slot" data-page={i}>
              <div
                className="page-frame"
                style={{ width: cssW, height: cssH }}
                data-loading={t("Loading…")}
              >
                {nearViewport && (
                  <img
                    className="page"
                    src={pageUrl(
                      doc.info.id,
                      i,
                      renderW,
                      doc.pageRevs[i] ?? doc.info.rev,
                      doc.viewRotation,
                    )}
                    width={cssW}
                    height={cssH}
                    // Visible page fetches first; neighbours are prefetch.
                    fetchPriority={isCurrent ? "high" : "low"}
                    onLoad={(e) => e.currentTarget.classList.add("ready")}
                    alt={`Page ${i + 1}`}
                  />
                )}
                {!editMode &&
                  doc.viewRotation === 0 &&
                  Math.abs(i - doc.currentPage) <= 1 && (
                    <TextLayer
                      docId={doc.info.id}
                      rev={doc.pageRevs[i] ?? doc.info.rev}
                      pageIndex={i}
                      scale={cssW / w}
                      pageHeightPt={h}
                    />
                  )}
                {searchHits.length > 0 &&
                  doc.viewRotation === 0 &&
                  searchHits.some((hit) => hit.pageIndex === i) && (
                    <div className="search-layer">
                      {searchHits.map((hit, hi) =>
                        hit.pageIndex === i
                          ? hit.rects.map(([x, y, rw, rh], ri) => (
                              <div
                                key={`${hi}-${ri}`}
                                className={`search-highlight ${hi === searchCurrent ? "current" : ""}`}
                                style={{
                                  left: x * (cssW / w),
                                  top: (h - y - rh) * (cssW / w),
                                  width: Math.max(rw * (cssW / w), 2),
                                  height: Math.max(rh * (cssW / w), 2),
                                }}
                              />
                            ))
                          : null,
                      )}
                    </div>
                  )}
                {!editMode &&
                  doc.viewRotation === 0 &&
                  (commentsByPage.get(i) ?? []).map((c, ci) =>
                    true ? (
                      <button
                        key={`marker-${ci}`}
                        className="comment-marker"
                        style={{
                          left: c.bounds[0] * (cssW / w),
                          top: (h - c.bounds[1] - c.bounds[3]) * (cssW / w),
                          width: Math.max(c.bounds[2] * (cssW / w), 14),
                          height: Math.max(c.bounds[3] * (cssW / w), 14),
                          ["--marker" as string]: c.color
                            ? `rgb(${c.color[0]}, ${c.color[1]}, ${c.color[2]})`
                            : undefined,
                        }}
                        onClick={() =>
                          c.id && focusComment(`${c.id[0]}-${c.id[1]}`, c.pageIndex)
                        }
                      >
                        <span className="comment-tooltip">
                          <span className="comment-tooltip-author">
                            <MessageSquareText size={11} /> {c.author || "Unknown"}
                          </span>
                          {c.contents.length > 160
                            ? `${c.contents.slice(0, 160)}…`
                            : c.contents}
                        </span>
                      </button>
                    ) : null,
                  )}
                {fillMode &&
                  doc.viewRotation === 0 &&
                  Math.abs(i - doc.currentPage) <= 2 && (
                    <FormLayer
                      docId={doc.info.id}
                      rev={doc.pageRevs[i] ?? doc.info.rev}
                      title={doc.info.title}
                      pageIndex={i}
                      scale={cssW / w}
                      pageHeightPt={h}
                    />
                  )}
                {redactMode &&
                  doc.viewRotation === 0 &&
                  Math.abs(i - doc.currentPage) <= 2 && (
                    <RedactLayer pageIndex={i} scale={cssW / w} pageHeightPt={h} />
                  )}
                {markupMode &&
                  doc.viewRotation === 0 &&
                  Math.abs(i - doc.currentPage) <= 2 && (
                    <MarkupLayer
                      doc={doc}
                      pageIndex={i}
                      scale={cssW / w}
                      pageHeightPt={h}
                      style={markupStyle}
                    />
                  )}
                {(placingSignature || placingStamp) && (
                  <div
                    className="signature-place-layer"
                    onClick={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      const xPt = (e.clientX - rect.left) / (cssW / w);
                      const yPt = h - (e.clientY - rect.top) / (cssW / w);
                      // Placements stay as movable overlays until Save bakes
                      // them into the PDF.
                      if (placingSignature) {
                        useApp.getState().addPlacement({
                          docId: doc.info.id,
                          page: i,
                          x: xPt,
                          y: yPt,
                          kind: "signature",
                          dataUrl: placingSignature,
                          widthPt: 150,
                        });
                        setPlacingSignature(null);
                      } else if (placingStamp) {
                        useApp.getState().addPlacement({
                          docId: doc.info.id,
                          page: i,
                          x: xPt,
                          y: yPt,
                          kind: "stamp",
                          text: placingStamp.text,
                          rgb: placingStamp.rgb,
                        });
                        setPlacingStamp(null);
                      }
                    }}
                  />
                )}
                {fillMode &&
                  pendingPlacements.some((p) => p.docId === doc.info.id && p.page === i) && (
                    <div className="pending-layer">
                      {pendingPlacements
                        .filter((p) => p.docId === doc.info.id && p.page === i)
                        .map((p) => (
                          <PendingItem
                            key={p.id}
                            p={p}
                            scale={cssW / w}
                            pageHeightPt={h}
                            selected={selectedPlacement === p.id}
                            onSelect={() => setSelectedPlacement(p.id)}
                          />
                        ))}
                    </div>
                  )}
                {editableHere && editTool === "draw" && Math.abs(i - doc.currentPage) <= 2 && (
                  <MarkupLayer
                    doc={doc}
                    pageIndex={i}
                    scale={cssW / w}
                    pageHeightPt={h}
                    style={{ ...markupStyle, tool: "draw", color: drawColor, strokeWidth: drawWidth }}
                  />
                )}
                {editableHere && editTool !== "draw" && i === doc.currentPage && (
                  <EditOverlay
                    doc={doc}
                    pageIndex={i}
                    scale={cssW / w}
                    pageHeightPt={h}
                    pageWidthPt={w}
                    addingText={addingText}
                    onTextPlaced={() => setEditTool("select")}
                    placingImage={editTool === "image" ? placingImage : null}
                    onImageDone={() => {
                      setPlacingImage(null);
                      setEditTool("select");
                    }}
                  />
                )}
              </div>
            </div>
          );
        })}
        </div>
      </div>
    </>
  );
}

/** One unsaved Fill & Sign placement: rendered over the page, draggable;
 *  signatures also resize from their corner, rotate from the top handle,
 *  and can be removed. Clicking selects it (for ⌘C / ⌘V and Delete). */
function PendingItem({
  p,
  scale,
  pageHeightPt,
  selected,
  onSelect,
}: {
  p: PendingPlacement;
  scale: number;
  pageHeightPt: number;
  selected: boolean;
  onSelect: () => void;
}) {
  const movePlacement = useApp((s) => s.movePlacement);
  const updatePlacement = useApp((s) => s.updatePlacement);
  const removePlacement = useApp((s) => s.removePlacement);
  const imgRef = useRef<HTMLImageElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const rot = p.rotation ?? 0;
  const drag = (e: React.PointerEvent, onMove: (ev: PointerEvent, dx: number, dy: number) => void) => {
    e.preventDefault();
    e.stopPropagation();
    onSelect();
    const startX = e.clientX;
    const startY = e.clientY;
    const move = (ev: PointerEvent) => onMove(ev, ev.clientX - startX, ev.clientY - startY);
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const aspect = () => {
    const img = imgRef.current;
    return img && img.naturalWidth > 0 ? img.naturalHeight / img.naturalWidth : 0.4;
  };
  const onMoveStart = (e: React.PointerEvent) => {
    const { x, y } = p;
    drag(e, (_ev, dx, dy) => movePlacement(p.id, x + dx / scale, y - dy / scale));
  };
  // Resize along the signature's own width axis. Unrotated: the top-left
  // corner stays put (y is the bottom edge); rotated: the centre does.
  const onResizeStart = (e: React.PointerEvent) => {
    const k = aspect();
    const w0 = p.widthPt ?? 150;
    const { x, y } = p;
    const th = (rot * Math.PI) / 180;
    drag(e, (_ev, dx, dy) => {
      const w = Math.min(600, Math.max(24, w0 + (dx * Math.cos(th) + dy * Math.sin(th)) / scale));
      if (rot === 0) updatePlacement(p.id, { widthPt: w, y: y + w0 * k - w * k });
      else {
        const cx = x + w0 / 2;
        const cy = y + (w0 * k) / 2;
        updatePlacement(p.id, { widthPt: w, x: cx - w / 2, y: cy - (w * k) / 2 });
      }
    });
  };
  // Drag the top handle to rotate: snaps to 0/90/180/270 within 4°, Shift
  // snaps to 15° steps.
  const onRotateStart = (e: React.PointerEvent) => {
    const r = boxRef.current!.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    drag(e, (ev) => {
      let a = (Math.atan2(ev.clientY - cy, ev.clientX - cx) * 180) / Math.PI + 90;
      a = ((a % 360) + 360) % 360;
      if (ev.shiftKey) a = Math.round(a / 15) * 15;
      else {
        const q = Math.round(a / 90) * 90;
        if (Math.abs(a - q) < 4) a = q;
      }
      updatePlacement(p.id, { rotation: Math.round(a) % 360 });
    });
  };
  const pos: React.CSSProperties = { left: p.x * scale, top: (pageHeightPt - p.y) * scale };
  return p.kind === "signature" ? (
    <div
      ref={boxRef}
      className={`pending-item pending-sig ${selected ? "selected" : ""}`}
      style={{
        ...pos,
        width: (p.widthPt ?? 150) * scale,
        transform: rot ? `translateY(-100%) rotate(${rot}deg)` : undefined,
      }}
      onPointerDown={onMoveStart}
    >
      <img ref={imgRef} src={p.dataUrl} draggable={false} alt={t("Unsaved signature")} />
      <span className="rotate-handle" onPointerDown={onRotateStart} title={t("Drag to rotate · Shift snaps to 15°")} />
      <span className="resize-handle" onPointerDown={onResizeStart} title={t("Drag to resize")} />
      <button
        className="pending-remove"
        title={t("Remove")}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={() => removePlacement(p.id)}
      >
        ×
      </button>
    </div>
  ) : (
    <span
      className={`pending-item pending-stamp ${selected ? "selected" : ""}`}
      style={{
        ...pos,
        fontSize: 28 * scale,
        color: p.rgb ? `rgb(${p.rgb[0]}, ${p.rgb[1]}, ${p.rgb[2]})` : undefined,
      }}
      onPointerDown={onMoveStart}
    >
      {p.text}
    </span>
  );
}
