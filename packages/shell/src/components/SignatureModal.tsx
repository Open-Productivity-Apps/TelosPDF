// Signature for Fill & Sign: draw one, or bring in a photo/scan of a real
// one. Images get their paper removed automatically (distance from the
// border colour), and an Erase / Keep brush fixes whatever the automatic
// pass got wrong. A live "on the page" preview shows exactly what will be
// placed. Saved on this device only (prefs) — it never leaves the machine.
import { useCallback, useEffect, useRef, useState } from "react";
import { Brush, Eraser, ImagePlus, PenLine, RefreshCcw, RotateCcw, RotateCw, Undo2 } from "lucide-react";
import { t } from "../i18n";
import { cropToInk, estimateBackground, loadImage, toCanvas } from "../lib/imageTools";
import { usePrefs } from "../prefs";
import { commands } from "../telos";

type Use = (dataUrl: string) => void;

/** Keep receiving moves outside the element; harmless if it can't. */
function capture(e: React.PointerEvent) {
  try {
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  } catch {
    /* pointer already released or not capturable */
  }
}

export default function SignatureModal({
  onClose,
  onUse,
}: {
  onClose: () => void;
  /** Hand back a PNG data URL; the caller enters click-to-place mode. */
  onUse: Use;
}) {
  const [tab, setTab] = useState<"draw" | "image">("draw");
  const savedSignature = usePrefs((s) => s.savedSignature);
  const setSavedSignature = usePrefs((s) => s.setSavedSignature);

  const use = (dataUrl: string) => {
    setSavedSignature(dataUrl);
    onUse(dataUrl);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const saved = savedSignature ? (
    <button className="modal-secondary sig-saved" onClick={() => onUse(savedSignature)} title={t("Use saved")}>
      <img src={savedSignature} alt="" />
      {t("Use saved")}
    </button>
  ) : null;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-card signature-card" onClick={(e) => e.stopPropagation()}>
        <div className="sig-head">
          <h3>{t("Your signature")}</h3>
          <div className="segmented">
            <button className={tab === "draw" ? "active" : ""} onClick={() => setTab("draw")}>
              <PenLine size={13} /> {t("Draw")}
            </button>
            <button className={tab === "image" ? "active" : ""} onClick={() => setTab("image")}>
              <ImagePlus size={13} /> {t("Image")}
            </button>
          </div>
        </div>
        {tab === "draw" ? (
          <DrawTab onUse={use} saved={saved} onCancel={onClose} />
        ) : (
          <ImageTab onUse={use} saved={saved} onCancel={onClose} />
        )}
      </div>
    </div>
  );
}

// ── Draw ─────────────────────────────────────────────────────────────────

const INKS: { label: string; css: string }[] = [
  { label: "Blue ink", css: "#1a3f8f" },
  { label: "Black ink", css: "#16181d" },
];

function DrawTab({ onUse, saved, onCancel }: { onUse: Use; saved: React.ReactNode; onCancel: () => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const points = useRef<[number, number][]>([]);
  const [hasInk, setHasInk] = useState(false);
  const [ink, setInk] = useState(INKS[0].css);

  // Backing store at device resolution, so strokes stay crisp and pointer
  // positions map 1:1 whatever width the modal lays out at.
  useEffect(() => {
    const canvas = canvasRef.current!;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    canvas.width = Math.round(canvas.clientWidth * dpr);
    canvas.height = Math.round(canvas.clientHeight * dpr);
  }, []);

  const pos = (e: React.PointerEvent): [number, number] => {
    const c = canvasRef.current!;
    const r = c.getBoundingClientRect();
    return [((e.clientX - r.left) * c.width) / r.width, ((e.clientY - r.top) * c.height) / r.height];
  };

  const ctx = () => {
    const c = canvasRef.current!;
    const g = c.getContext("2d")!;
    g.lineWidth = 2.6 * (c.width / c.clientWidth);
    g.lineCap = "round";
    g.lineJoin = "round";
    g.strokeStyle = ink;
    return g;
  };

  const start = (e: React.PointerEvent) => {
    capture(e);
    points.current = [pos(e)];
  };

  // Quadratic segments through midpoints: smooth curves, no corners.
  const move = (e: React.PointerEvent) => {
    if (points.current.length === 0) return;
    const pts = points.current;
    pts.push(pos(e));
    if (pts.length < 3) return;
    const [a, b, c] = pts.slice(-3);
    const g = ctx();
    g.beginPath();
    g.moveTo((a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
    g.quadraticCurveTo(b[0], b[1], (b[0] + c[0]) / 2, (b[1] + c[1]) / 2);
    g.stroke();
    setHasInk(true);
  };

  const end = () => {
    const pts = points.current;
    if (pts.length > 0 && pts.length < 3) {
      // A tap leaves a dot.
      const g = ctx();
      g.beginPath();
      g.arc(pts[0][0], pts[0][1], g.lineWidth / 2, 0, Math.PI * 2);
      g.fillStyle = ink;
      g.fill();
      setHasInk(true);
    }
    points.current = [];
  };

  const clear = () => {
    const c = canvasRef.current!;
    c.getContext("2d")!.clearRect(0, 0, c.width, c.height);
    setHasInk(false);
  };

  const use = () => {
    const out = cropToInk(canvasRef.current!);
    if (out) onUse(out.dataUrl);
  };

  return (
    <>
      <p className="modal-body-text">{t("Draw below, then click on the page where it should go.")}</p>
      <canvas
        ref={canvasRef}
        className="signature-canvas"
        onPointerDown={start}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={end}
      />
      <div className="sig-row">
        <div className="swatch-row">
          {INKS.map((i) => (
            <button
              key={i.css}
              className={`swatch ${ink === i.css ? "on" : ""}`}
              style={{ background: i.css }}
              title={t(i.label)}
              onClick={() => setInk(i.css)}
            />
          ))}
        </div>
        <span className="editor-hint">{t("Saved on this device only.")}</span>
      </div>
      <div className="modal-actions">
        {saved}
        <div className="spacer" />
        <button className="modal-secondary" onClick={hasInk ? clear : onCancel}>
          {hasInk ? t("Clear") : t("Cancel")}
        </button>
        <button className="modal-primary" disabled={!hasInk} onClick={use}>
          {t("Use signature")}
        </button>
      </div>
    </>
  );
}

// ── Image ────────────────────────────────────────────────────────────────

interface Source {
  w: number;
  h: number;
  rgba: Uint8ClampedArray;
  bg: [number, number, number];
  /** Per-pixel colour distance from the background, 0–255. */
  dist: Uint8Array;
}

/** Brush edits: 0 = automatic, 1 = keep, 2 = erase. */
type Mask = Uint8Array;

const MAX_SIDE = 1600;

function analyse(img: HTMLImageElement): Source {
  const canvas = toCanvas(img, MAX_SIDE);
  const data = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
  const bg = estimateBackground(data);
  const n = canvas.width * canvas.height;
  const dist = new Uint8Array(n);
  const px = data.data;
  for (let i = 0; i < n; i++) {
    const dr = px[i * 4] - bg[0];
    const dg = px[i * 4 + 1] - bg[1];
    const db = px[i * 4 + 2] - bg[2];
    dist[i] = Math.min(255, Math.sqrt((dr * dr + dg * dg + db * db) / 3));
  }
  return { w: canvas.width, h: canvas.height, rgba: px, bg, dist };
}

/** Turn the image (and its brush edits) a quarter turn. */
function rotate90(src: Source, mask: Mask, clockwise: boolean): [Source, Mask] {
  const { w, h } = src;
  const nw = h;
  const rgba = new Uint8ClampedArray(w * h * 4);
  const dist = new Uint8Array(w * h);
  const m = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const nx = clockwise ? h - 1 - y : y;
      const ny = clockwise ? x : w - 1 - x;
      const i = y * w + x;
      const j = ny * nw + nx;
      rgba[j * 4] = src.rgba[i * 4];
      rgba[j * 4 + 1] = src.rgba[i * 4 + 1];
      rgba[j * 4 + 2] = src.rgba[i * 4 + 2];
      rgba[j * 4 + 3] = src.rgba[i * 4 + 3];
      dist[j] = src.dist[i];
      m[j] = mask[i];
    }
  }
  return [{ w: nw, h: w, rgba, bg: src.bg, dist }, m];
}

/** Result pixels: automatic background removal, then the brush edits. */
function compose(src: Source, mask: Mask, strength: number, removeBg: boolean, out: ImageData) {
  const { rgba, dist, bg } = src;
  const o = out.data;
  // Strength 0–100 → distance threshold, with a soft band so edges stay
  // anti-aliased instead of jagged.
  const centre = 6 + strength * 1.3;
  const band = 10;
  for (let i = 0, n = src.w * src.h; i < n; i++) {
    const p = i * 4;
    const a0 = rgba[p + 3];
    const m = mask[i];
    let f = 1;
    if (m === 2) f = 0;
    else if (m === 0 && removeBg) {
      const x = (dist[i] - (centre - band)) / (2 * band);
      f = x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x);
    }
    if (f > 0 && f < 1) {
      // Lift the paper's tint out of soft edge pixels (un-blend from bg).
      for (let c = 0; c < 3; c++) {
        o[p + c] = Math.max(0, Math.min(255, (rgba[p + c] - bg[c] * (1 - f)) / f));
      }
    } else {
      o[p] = rgba[p];
      o[p + 1] = rgba[p + 1];
      o[p + 2] = rgba[p + 2];
    }
    o[p + 3] = a0 * f;
  }
}

function ImageTab({ onUse, saved, onCancel }: { onUse: Use; saved: React.ReactNode; onCancel: () => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [src, setSrc] = useState<Source | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [removeBg, setRemoveBg] = useState(true);
  const [strength, setStrength] = useState(45);
  const [tool, setTool] = useState<"erase" | "keep">("erase");
  const [brush, setBrush] = useState(22);
  const [backdrop, setBackdrop] = useState<"checker" | "paper">("checker");
  const [preview, setPreview] = useState<string | null>(null);
  const [cursor, setCursor] = useState<[number, number] | null>(null);
  const mask = useRef<Mask>(new Uint8Array(0));
  const undo = useRef<Mask[]>([]);
  const [undoCount, setUndoCount] = useState(0);
  const out = useRef<ImageData | null>(null);
  const raf = useRef(0);
  const stroke = useRef<[number, number] | null>(null);

  const pick = async () => {
    setError(null);
    try {
      const dataUrl = await commands.pickImageData();
      if (!dataUrl) return;
      setLoading(true);
      const s = analyse(await loadImage(dataUrl));
      mask.current = new Uint8Array(s.w * s.h);
      undo.current = [];
      setUndoCount(0);
      out.current = new ImageData(s.w, s.h);
      setSrc(s);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  // Repaint the editor now; refresh the on-page preview a beat later (it
  // crops and encodes a PNG, too slow for every brush dab).
  const previewTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const redraw = useCallback(() => {
    cancelAnimationFrame(raf.current);
    raf.current = requestAnimationFrame(() => {
      const c = canvasRef.current;
      if (!src || !c || !out.current) return;
      compose(src, mask.current, strength, removeBg, out.current);
      c.getContext("2d")!.putImageData(out.current, 0, 0);
      clearTimeout(previewTimer.current);
      previewTimer.current = setTimeout(() => {
        const cropped = canvasRef.current && cropToInk(canvasRef.current);
        setPreview(cropped ? cropped.dataUrl : null);
      }, 180);
    });
  }, [src, strength, removeBg]);

  useEffect(() => {
    const c = canvasRef.current;
    if (src && c) {
      c.width = src.w;
      c.height = src.h;
    }
  }, [src]);
  useEffect(redraw, [redraw]);
  useEffect(() => () => clearTimeout(previewTimer.current), []);

  // Pointer → image pixels, and brush radius in image pixels.
  const toImage = (e: React.PointerEvent): [number, number] => {
    const r = canvasRef.current!.getBoundingClientRect();
    return [((e.clientX - r.left) * src!.w) / r.width, ((e.clientY - r.top) * src!.h) / r.height];
  };
  const radius = () => (brush / 2) * (src!.w / canvasRef.current!.getBoundingClientRect().width);

  const dab = (x: number, y: number) => {
    const m = mask.current;
    const { w, h } = src!;
    const rad = radius();
    const value = tool === "erase" ? 2 : 1;
    for (let yy = Math.max(0, Math.floor(y - rad)); yy <= Math.min(h - 1, Math.ceil(y + rad)); yy++) {
      for (let xx = Math.max(0, Math.floor(x - rad)); xx <= Math.min(w - 1, Math.ceil(x + rad)); xx++) {
        if ((xx - x) ** 2 + (yy - y) ** 2 <= rad * rad) m[yy * w + xx] = value;
      }
    }
  };

  const paintTo = (p: [number, number]) => {
    const from = stroke.current ?? p;
    const steps = Math.max(1, Math.ceil(Math.hypot(p[0] - from[0], p[1] - from[1]) / Math.max(1, radius() / 2)));
    for (let k = 1; k <= steps; k++) {
      dab(from[0] + ((p[0] - from[0]) * k) / steps, from[1] + ((p[1] - from[1]) * k) / steps);
    }
    stroke.current = p;
    redraw();
  };

  const onDown = (e: React.PointerEvent) => {
    if (!src || e.button !== 0) return;
    capture(e);
    undo.current.push(mask.current.slice());
    if (undo.current.length > 20) undo.current.shift();
    setUndoCount(undo.current.length);
    stroke.current = null;
    paintTo(toImage(e));
  };

  const onMove = (e: React.PointerEvent) => {
    const r = wrapRef.current!.getBoundingClientRect();
    setCursor([e.clientX - r.left, e.clientY - r.top]);
    if (stroke.current) paintTo(toImage(e));
  };

  const onUp = () => {
    stroke.current = null;
  };

  const undoStroke = () => {
    const prev = undo.current.pop();
    if (prev) mask.current = prev;
    setUndoCount(undo.current.length);
    redraw();
  };

  const turn = (clockwise: boolean) => {
    if (!src) return;
    const [next, m] = rotate90(src, mask.current, clockwise);
    mask.current = m;
    undo.current = [];
    setUndoCount(0);
    out.current = new ImageData(next.w, next.h);
    setSrc(next);
  };

  const resetEdits = () => {
    undo.current.push(mask.current.slice());
    setUndoCount(undo.current.length);
    mask.current = new Uint8Array(src!.w * src!.h);
    redraw();
  };

  // ⌘Z / Ctrl+Z undoes the last brush stroke while the editor is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "z") {
        e.preventDefault();
        e.stopPropagation();
        undoStroke();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  const use = () => {
    const cropped = canvasRef.current && cropToInk(canvasRef.current);
    if (cropped) onUse(cropped.dataUrl);
  };

  if (!src) {
    return (
      <>
        <button className="sig-drop" onClick={() => void pick()} disabled={loading}>
          <ImagePlus size={26} strokeWidth={1.5} />
          <strong>{loading ? t("Reading image…") : t("Choose an image of your signature…")}</strong>
          <span>{t("A photo or scan on plain paper works best. The paper is removed for you.")}</span>
        </button>
        {error && <p className="sig-error">{error}</p>}
        <div className="modal-actions">
          {saved}
          <div className="spacer" />
          <button className="modal-secondary" onClick={onCancel}>
            {t("Cancel")}
          </button>
          <button className="modal-primary" disabled>
            {t("Use signature")}
          </button>
        </div>
      </>
    );
  }

  return (
    <>
      <div className="sig-row">
        <label className="sig-check">
          <input type="checkbox" checked={removeBg} onChange={(e) => setRemoveBg(e.target.checked)} />
          {t("Remove background")}
        </label>
        <input
          type="range"
          min={0}
          max={100}
          value={strength}
          disabled={!removeBg}
          onChange={(e) => setStrength(Number(e.target.value))}
          title={t("How much of the paper to remove")}
        />
        <button className="edit-tool" onClick={() => turn(false)} title={t("Rotate left")}>
          <RotateCcw size={14} />
        </button>
        <button className="edit-tool" onClick={() => turn(true)} title={t("Rotate right")}>
          <RotateCw size={14} />
        </button>
        <div className="spacer" />
        <div className="segmented">
          <button className={backdrop === "checker" ? "active" : ""} onClick={() => setBackdrop("checker")}>
            {t("Transparent")}
          </button>
          <button className={backdrop === "paper" ? "active" : ""} onClick={() => setBackdrop("paper")}>
            {t("On paper")}
          </button>
        </div>
      </div>

      <div
        ref={wrapRef}
        className={`sig-editor ${backdrop}`}
        onPointerLeave={() => setCursor(null)}
      >
        <canvas
          ref={canvasRef}
          className="sig-image"
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
        />
        {cursor && (
          <span
            className={`sig-brush ${tool}`}
            style={{ left: cursor[0], top: cursor[1], width: brush, height: brush }}
          />
        )}
      </div>

      <div className="sig-row">
        <div className="segmented">
          <button className={tool === "erase" ? "active" : ""} onClick={() => setTool("erase")} title={t("Brush away anything that isn't your signature")}>
            <Eraser size={13} /> {t("Erase")}
          </button>
          <button className={tool === "keep" ? "active" : ""} onClick={() => setTool("keep")} title={t("Brush back parts of the signature that were removed")}>
            <Brush size={13} /> {t("Keep")}
          </button>
        </div>
        <input
          type="range"
          min={4}
          max={80}
          value={brush}
          onChange={(e) => setBrush(Number(e.target.value))}
          title={t("Brush size")}
        />
        <button className="edit-tool" onClick={undoStroke} disabled={undoCount === 0} title={t("Undo brush stroke")}>
          <Undo2 size={14} />
        </button>
        <button className="edit-tool" onClick={resetEdits} title={t("Reset brush edits")}>
          <RefreshCcw size={14} />
        </button>
        <div className="spacer" />
        <button className="edit-tool" onClick={() => void pick()}>
          {t("Another image…")}
        </button>
      </div>

      <div className="sig-preview">
        <span className="sig-preview-label">{t("On the page")}</span>
        <div className="sig-paper">
          {preview ? <img src={preview} alt={t("Signature preview")} /> : <em>{t("Nothing left to place")}</em>}
          <span className="sig-line" />
        </div>
      </div>

      <div className="modal-actions">
        {saved}
        <div className="spacer" />
        <button className="modal-secondary" onClick={onCancel}>
          {t("Cancel")}
        </button>
        <button className="modal-primary" disabled={!preview} onClick={use}>
          {t("Use signature")}
        </button>
      </div>
    </>
  );
}
