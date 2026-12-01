// Edit-PDF overlay for one page: clickable boxes over PDFium page objects,
// text editing with a formatting bar, object deletion, click-to-add text,
// and placing an image (move, corner-resize, rotate before it is baked in).
import { useEffect, useRef, useState } from "react";
import { t } from "../i18n";
import type { PreparedImage } from "../lib/imageTools";
import { commands, type PageObjectEntry, type TextResult, type TextStyle } from "../telos";
import { useApp, type OpenDoc } from "../store";
import TextStyleBar, { previewCss } from "./TextStyleBar";

/** Add-text style the user last chose (this session). */
let lastAddStyle: Pick<TextStyle, "rgb" | "bold" | "italic" | "underline" | "align"> & {
  font: TextStyle["font"];
  size: number | null;
} = { font: "match", size: null, rgb: [0, 0, 0], bold: false, italic: false, underline: false, align: "left" };

/** Light, colourless text — a form's "type here" placeholder. */
function isPlaceholder(o: PageObjectEntry): boolean {
  const c = o.style?.rgb;
  if (!c) return false;
  return Math.min(...c) > 110 && Math.max(...c) - Math.min(...c) < 30;
}

/** Style a text run starts from in the formatting bar. Placeholders start
 *  black — filling one in shouldn't leave the answer grey. */
function styleOf(o: PageObjectEntry): TextStyle {
  return {
    font: "match",
    likeIndex: o.index,
    size: Math.round((o.style?.size ?? 12) * 2) / 2,
    rgb: isPlaceholder(o) ? [0, 0, 0] : (o.style?.rgb ?? [0, 0, 0]),
    bold: o.style?.bold ?? false,
    italic: o.style?.italic ?? false,
    underline: false,
    align: "left",
  };
}

const sameStyle = (a: TextStyle, b: TextStyle) => JSON.stringify(a) === JSON.stringify(b);

let measureCtx: CanvasRenderingContext2D | null = null;
/** Width in px of the longest line, in the composer's preview font, so the
 *  box grows with what's typed instead of clipping it. */
function longestLinePx(text: string, css: React.CSSProperties): number {
  measureCtx ??= document.createElement("canvas").getContext("2d");
  if (!measureCtx) return 0;
  measureCtx.font = `${css.fontStyle ?? "normal"} ${css.fontWeight ?? 400} ${css.fontSize}px ${css.fontFamily}`;
  return Math.max(0, ...text.split("\n").map((l) => measureCtx!.measureText(l || " ").width));
}

/** Text object nearest to a point (PDF points), for "match the document". */
function nearestText(objects: PageObjectEntry[], x: number, y: number): PageObjectEntry | null {
  let best: PageObjectEntry | null = null;
  let bestD = Infinity;
  for (const o of objects) {
    if (o.kind !== "text" || !o.style || !(o.text ?? "").trim()) continue;
    const [bx, by, bw, bh] = o.bounds;
    const dx = Math.max(bx - x, 0, x - (bx + bw));
    const dy = Math.max(by - y, 0, y - (by + bh));
    const d = Math.hypot(dx, dy * 1.5);
    if (d < bestD) {
      bestD = d;
      best = o;
    }
  }
  return best;
}

interface Props {
  doc: OpenDoc;
  pageIndex: number;
  /** CSS pixels per PDF point at the current zoom. */
  scale: number;
  /** Page height in PDF points (unrotated). */
  pageHeightPt: number;
  pageWidthPt: number;
  addingText: boolean;
  onTextPlaced: () => void;
  /** Image waiting to be placed (Edit PDF → Image), if any. */
  placingImage: PreparedImage | null;
  /** The image was placed or cancelled. */
  onImageDone: () => void;
}

/** An image being positioned: top-left + width in PDF points (top-down y),
 *  turned `rot` degrees clockwise about its centre. */
interface ImageBox {
  x: number;
  top: number;
  w: number;
  rot: number;
}

/** Text being typed with Add text: top-left in PDF points (top-down y). */
interface Composer {
  x: number;
  top: number;
  text: string;
  style: TextStyle;
  /** Font name of the matched document text, for the menu and preview. */
  documentFont: string | null;
}

export default function EditOverlay({
  doc,
  pageIndex,
  scale,
  pageHeightPt,
  pageWidthPt,
  addingText,
  onTextPlaced,
  placingImage,
  onImageDone,
}: Props) {
  const updateInfo = useApp((s) => s.updateInfo);
  const showToast = useApp((s) => s.showToast);
  const [objects, setObjects] = useState<PageObjectEntry[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  // Formatting of the run being edited, and what it started as: an
  // unchanged style keeps the run's own font and spacing exactly.
  const [editStyle, setEditStyle] = useState<TextStyle | null>(null);
  const [initialStyle, setInitialStyle] = useState<TextStyle | null>(null);
  const [composer, setComposer] = useState<Composer | null>(null);
  const draftRef = useRef<HTMLTextAreaElement>(null);
  // Drag-to-move: pixel delta while dragging; committed on mouse-up.
  const [drag, setDrag] = useState<{ index: number; x0: number; y0: number; dx: number; dy: number; moved: boolean } | null>(null);
  // After the drop, keep the box at its new spot until the fresh render
  // arrives — without this the element snaps back for the save round-trip
  // and moving feels laggy.
  const [settling, setSettling] = useState<{ index: number; dx: number; dy: number } | null>(null);
  const [busyOp, setBusyOp] = useState(false);
  const [imageBox, setImageBox] = useState<ImageBox | null>(null);
  useEffect(() => setImageBox(null), [placingImage]);
  const aspect = placingImage ? placingImage.height / placingImage.width : 1;

  const { id, rev, title } = { id: doc.info.id, rev: doc.info.rev, title: doc.info.title };

  useEffect(() => {
    if (!addingText) setComposer(null);
  }, [addingText]);

  useEffect(() => {
    setSelected(null);
    commands.getPageObjects(id, pageIndex).then(
      (list) => {
        setObjects(list);
        setSettling(null);
      },
      () => setObjects([]),
    );
  }, [id, rev, pageIndex]);

  const selectedObject = objects.find((o) => o.index === selected) ?? null;

  const report = (r: TextResult) => {
    updateInfo(r.info, pageIndex);
    if (r.fellBack) {
      showToast(t("The document's font doesn't have some of these characters, so those lines use Helvetica."));
    }
  };

  const apply = async () => {
    if (selectedObject == null || busyOp) return;
    setBusyOp(true);
    try {
      const restyled =
        editStyle && initialStyle && (!sameStyle(editStyle, initialStyle) || isPlaceholder(selectedObject));
      if (restyled && editStyle) {
        report(await commands.restyleTextObject(id, pageIndex, selectedObject.index, draft, editStyle, title));
      } else {
        updateInfo(await commands.editTextObject(id, pageIndex, selectedObject.index, draft, title), pageIndex);
      }
      setSelected(null);
    } catch (e) {
      showToast(String(e));
    } finally {
      setBusyOp(false);
    }
  };

  const addText = async () => {
    if (!composer || busyOp) return;
    if (!composer.text.trim()) {
      setComposer(null);
      return;
    }
    const { x, top, text, style } = composer;
    setBusyOp(true);
    try {
      // First baseline sits about one ascent below the box's top edge.
      report(await commands.addStyledText(id, pageIndex, x, pageHeightPt - top - style.size * 0.8, text, style, title));
      lastAddStyle = { ...style, size: style.size };
      setComposer(null);
      onTextPlaced();
    } catch (err) {
      showToast(String(err));
    } finally {
      setBusyOp(false);
    }
  };

  const removeObject = async () => {
    if (selectedObject == null) return;
    try {
      updateInfo(
        await commands.deletePageObject(id, pageIndex, selectedObject.index, title),
        pageIndex,
      );
      setSelected(null);
    } catch (e) {
      showToast(String(e));
    }
  };

  const startDrag = (index: number, e: React.MouseEvent) => {
    e.preventDefault();
    setDrag({ index, x0: e.clientX, y0: e.clientY, dx: 0, dy: 0, moved: false });
  };

  const onDragMove = (e: React.MouseEvent) => {
    if (!drag) return;
    const dx = e.clientX - drag.x0;
    const dy = e.clientY - drag.y0;
    setDrag({ ...drag, dx, dy, moved: drag.moved || Math.hypot(dx, dy) > 3 });
  };

  const endDrag = async () => {
    if (!drag) return;
    const { index, dx, dy, moved } = drag;
    setDrag(null);
    if (!moved) {
      // Treat as a click: select the object.
      const o = objects.find((obj) => obj.index === index);
      setSelected(index);
      setDraft(o?.text ?? "");
      const st = o?.kind === "text" ? styleOf(o) : null;
      setEditStyle(st);
      // A placeholder's starting style already differs (black), so keep
      // the original look as the baseline for "changed?".
      setInitialStyle(o && st ? { ...st, rgb: o.style?.rgb ?? st.rgb } : null);
      // Placeholders: select the words so typing replaces them.
      if (o && isPlaceholder(o)) requestAnimationFrame(() => draftRef.current?.select());
      return;
    }
    setSettling({ index, dx, dy });
    setBusyOp(true);
    try {
      updateInfo(
        await commands.movePageObject(id, pageIndex, index, dx / scale, -dy / scale, title),
        pageIndex,
      );
    } catch (e) {
      setSettling(null);
      showToast(String(e));
    } finally {
      setBusyOp(false);
    }
  };

  const replaceImage = async () => {
    if (selectedObject == null) return;
    try {
      const next = await commands.replaceImageObject(
        id,
        pageIndex,
        selectedObject.index,
        title,
      );
      if (next) updateInfo(next, pageIndex);
      setSelected(null);
    } catch (e) {
      showToast(String(e));
    }
  };

  // First click drops the image with its top-left there, at its natural
  // size (96 px = 72 pt) capped to half the page width.
  const dropImage = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!placingImage || imageBox) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const w = Math.min(placingImage.width * 0.75, pageWidthPt * 0.5);
    setImageBox({ x: (e.clientX - rect.left) / scale, top: (e.clientY - rect.top) / scale, w, rot: 0 });
  };

  const boxRef = useRef<HTMLDivElement>(null);
  // Rotate by dragging the handle above the box: snaps to 0/90/180/270
  // within 4°, Shift snaps to 15° steps.
  const rotateImage = (e: React.PointerEvent) => {
    if (!imageBox || !boxRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    const r = boxRef.current.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const onMove = (ev: PointerEvent) => {
      let a = (Math.atan2(ev.clientY - cy, ev.clientX - cx) * 180) / Math.PI + 90;
      a = ((a % 360) + 360) % 360;
      if (ev.shiftKey) a = Math.round(a / 15) * 15;
      else {
        const q = Math.round(a / 90) * 90;
        if (Math.abs(a - q) < 4) a = q;
      }
      setImageBox((b) => (b ? { ...b, rot: Math.round(a) % 360 } : b));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const dragImage = (e: React.PointerEvent, resize: boolean) => {
    if (!imageBox) return;
    e.preventDefault();
    e.stopPropagation();
    const start = { x: e.clientX, y: e.clientY, box: imageBox };
    const onMove = (ev: PointerEvent) => {
      const dx = (ev.clientX - start.x) / scale;
      const dy = (ev.clientY - start.y) / scale;
      const b = start.box;
      if (!resize) {
        setImageBox({ ...b, x: b.x + dx, top: b.top + dy });
        return;
      }
      // Measure along the box's own width axis; unrotated boxes keep their
      // top-left corner, rotated ones their centre.
      const th = (b.rot * Math.PI) / 180;
      const w = Math.max(12, b.w + dx * Math.cos(th) + dy * Math.sin(th));
      if (b.rot === 0) setImageBox({ ...b, w });
      else {
        const cx = b.x + b.w / 2;
        const cy = b.top + (b.w * aspect) / 2;
        setImageBox({ ...b, w, x: cx - w / 2, top: cy - (w * aspect) / 2 });
      }
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const commitImage = async () => {
    if (!placingImage || !imageBox || busyOp) return;
    const h = imageBox.w * aspect;
    setBusyOp(true);
    try {
      updateInfo(
        await commands.insertImage(
          id,
          pageIndex,
          imageBox.x,
          pageHeightPt - imageBox.top - h,
          imageBox.w,
          h,
          placingImage.dataUrl,
          title,
          imageBox.rot,
        ),
        pageIndex,
      );
      onImageDone();
    } catch (err) {
      showToast(String(err));
    } finally {
      setBusyOp(false);
    }
  };

  useEffect(() => {
    if (!placingImage) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onImageDone();
      else if (e.key === "Enter" && imageBox) void commitImage();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // Click to add: a composer opens where you clicked, styled like the
  // nearest text on the page (its font and size), in black.
  const placeText = (e: React.MouseEvent<HTMLDivElement>) => {
    // Clicking away from an open composer adds what was typed.
    if (composer) {
      if (composer.text.trim()) void addText();
      else setComposer(null);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const x = (e.clientX - rect.left) / scale;
    const top = (e.clientY - rect.top) / scale;
    const near = nearestText(objects, x, pageHeightPt - top);
    const font = lastAddStyle.font === "match" && !near ? "helvetica" : lastAddStyle.font;
    setComposer({
      x,
      top,
      text: "",
      documentFont: near?.style?.fontName ?? null,
      style: {
        font,
        likeIndex: near?.index ?? null,
        size: lastAddStyle.size ?? Math.round((near?.style?.size ?? 12) * 2) / 2,
        rgb: lastAddStyle.rgb,
        bold: lastAddStyle.bold,
        italic: lastAddStyle.italic,
        underline: lastAddStyle.underline,
        align: lastAddStyle.align,
      },
    });
  };

  return (
    <div
      className={`edit-overlay ${addingText || (placingImage && !imageBox) ? "placing" : ""}`}
      onClick={addingText ? placeText : placingImage ? dropImage : undefined}
      onMouseMove={onDragMove}
      onMouseUp={() => void endDrag()}
      onMouseLeave={() => drag?.moved && void endDrag()}
    >
      {composer && (
        <div
          className="text-composer"
          style={{ left: composer.x * scale, top: composer.top * scale }}
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <textarea
            autoFocus
            rows={Math.max(1, composer.text.split("\n").length)}
            value={composer.text}
            placeholder={t("Type here")}
            style={(() => {
              const css = previewCss(composer.style, scale, composer.documentFont ?? undefined);
              return { ...css, width: Math.max(160, longestLinePx(composer.text || t("Type here"), css) + 18) };
            })()}
            onChange={(e) => setComposer({ ...composer, text: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Escape") setComposer(null);
              else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void addText();
            }}
          />
          <div className="text-composer-panel">
            <TextStyleBar
              style={composer.style}
              documentFont={composer.documentFont}
              onChange={(style) => setComposer({ ...composer, style })}
            />
            <div className="composer-actions">
              <span className="editor-hint">{t("Enter adds a line · ⌘Enter adds the text")}</span>
              <button className="modal-primary" disabled={busyOp || !composer.text.trim()} onClick={() => void addText()}>
                {busyOp ? t("Adding…") : t("Add")}
              </button>
              <button className="modal-secondary" onClick={() => setComposer(null)}>
                {t("Cancel")}
              </button>
            </div>
          </div>
        </div>
      )}
      {placingImage && imageBox && (
        <>
          <div
            ref={boxRef}
            className="image-place-box"
            style={{
              left: imageBox.x * scale,
              top: imageBox.top * scale,
              width: imageBox.w * scale,
              height: imageBox.w * aspect * scale,
              transform: imageBox.rot ? `rotate(${imageBox.rot}deg)` : undefined,
            }}
            onPointerDown={(e) => dragImage(e, false)}
            onClick={(e) => e.stopPropagation()}
          >
            <img src={placingImage.dataUrl} draggable={false} alt="" />
            <span className="rotate-handle" onPointerDown={rotateImage} title={t("Drag to rotate · Shift snaps to 15°")} />
            <span className="resize-handle" onPointerDown={(e) => dragImage(e, true)} title={t("Drag to resize")} />
          </div>
          <div
            className="image-place-actions"
            style={{
              left: imageBox.x * scale,
              top: (imageBox.top + imageBox.w * aspect / 2) * scale + rotatedHalfHeight(imageBox, aspect) * scale + 10,
            }}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            {imageBox.rot !== 0 && <span className="editor-hint">{imageBox.rot}°</span>}
            <button className="modal-primary" disabled={busyOp} onClick={() => void commitImage()}>
              {busyOp ? t("Placing…") : t("Place")}
            </button>
            <button className="modal-secondary" onClick={onImageDone}>
              {t("Cancel")}
            </button>
          </div>
        </>
      )}
      {!addingText &&
        !placingImage &&
        objects.map((o) => {
          const [x, y, w, h] = o.bounds;
          if (w <= 0 || h <= 0) return null;
          return (
            <button
              key={`${rev}-${o.index}`}
              className={`object-box ${o.kind} ${selected === o.index ? "selected" : ""} ${drag?.index === o.index && drag.moved ? "dragging" : ""}`}
              style={{
                left: x * scale,
                top: (pageHeightPt - y - h) * scale,
                width: Math.max(w * scale, 6),
                height: Math.max(h * scale, 6),
                transform:
                  drag?.index === o.index && drag.moved
                    ? `translate(${drag.dx}px, ${drag.dy}px)`
                    : settling?.index === o.index
                      ? `translate(${settling.dx}px, ${settling.dy}px)`
                      : undefined,
              }}
              title={o.kind === "text" ? "Drag to move · click to edit" : `${o.kind} — drag to move`}
              onMouseDown={(e) => startDrag(o.index, e)}
              onClick={(e) => e.stopPropagation()}
            />
          );
        })}

      {selectedObject && (
        <div
          className="object-editor"
          style={{
            left: Math.max(0, selectedObject.bounds[0] * scale),
            top:
              (pageHeightPt - selectedObject.bounds[1]) * scale + 6,
          }}
          onClick={(e) => e.stopPropagation()}
        >
          {selectedObject.kind === "text" ? (
            <>
              <textarea
                ref={draftRef}
                autoFocus
                rows={2}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void apply();
                  else if (e.key === "Escape") setSelected(null);
                }}
              />
              {editStyle && (
                <TextStyleBar
                  style={editStyle}
                  documentFont={selectedObject.style?.fontName}
                  onChange={setEditStyle}
                />
              )}
              <div className="editor-hint">
                {t("Enter starts a new line · ⌘Enter applies. Keeps the document's font; lines it can't spell use Helvetica.")}
              </div>
              <div className="composer-actions">
                <button className="modal-primary" disabled={busyOp} onClick={() => void apply()}>
                  {busyOp ? t("Applying…") : t("Apply")}
                </button>
                <button className="modal-secondary" onClick={() => void removeObject()}>
                  {t("Delete")}
                </button>
                <button className="modal-secondary" onClick={() => setSelected(null)}>
                  {t("Cancel")}
                </button>
              </div>
            </>
          ) : (
            <div className="composer-actions">
              <span className="editor-hint">{selectedObject.kind} object</span>
              {selectedObject.kind === "image" && (
                <button className="modal-primary" onClick={() => void replaceImage()}>
                  Replace…
                </button>
              )}
              <button className="modal-secondary" onClick={() => void removeObject()}>
                Delete
              </button>
              <button className="modal-secondary" onClick={() => setSelected(null)}>
                Cancel
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Half the height of a rotated box's on-screen bounds, in points. */
function rotatedHalfHeight(b: ImageBox, aspect: number): number {
  const th = (b.rot * Math.PI) / 180;
  const w = b.w;
  const h = b.w * aspect;
  return (Math.abs(w * Math.sin(th)) + Math.abs(h * Math.cos(th))) / 2;
}
