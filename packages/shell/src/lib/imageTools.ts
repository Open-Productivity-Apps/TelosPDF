// Image helpers for the signature editor and Edit PDF → Insert image.
// Everything happens in a canvas so the backend only ever receives PNG or
// JPEG, already upright (the <img> decode applies EXIF orientation) and no
// larger than it needs to be.

export interface PreparedImage {
  dataUrl: string;
  width: number;
  height: number;
  hasAlpha: boolean;
}

export function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("This image can't be read here. Try a PNG or JPEG."));
    img.src = src;
  });
}

/** Draw `img` scaled so its long side is at most `maxSide` px. */
export function toCanvas(img: CanvasImageSource & { naturalWidth: number; naturalHeight: number }, maxSide: number) {
  const k = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(img.naturalWidth * k));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * k));
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function anyTransparent(data: Uint8ClampedArray): boolean {
  for (let i = 3; i < data.length; i += 4) if (data[i] < 255) return true;
  return false;
}

/** Upright, size-capped PNG (if it has transparency) or JPEG (if not). */
export async function prepareImage(src: string, maxSide = 2400): Promise<PreparedImage> {
  const canvas = toCanvas(await loadImage(src), maxSide);
  const ctx = canvas.getContext("2d")!;
  const hasAlpha = anyTransparent(ctx.getImageData(0, 0, canvas.width, canvas.height).data);
  return {
    dataUrl: hasAlpha ? canvas.toDataURL("image/png") : canvas.toDataURL("image/jpeg", 0.9),
    width: canvas.width,
    height: canvas.height,
    hasAlpha,
  };
}

/** Median colour of the outer ring of pixels — the paper behind a signature. */
export function estimateBackground(img: ImageData): [number, number, number] {
  const { width: w, height: h, data } = img;
  const ring = Math.max(2, Math.round(Math.min(w, h) * 0.04));
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  const step = Math.max(1, Math.round((w + h) / 600));
  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      if (x >= ring && x < w - ring && y >= ring && y < h - ring) continue;
      const i = (y * w + x) * 4;
      if (data[i + 3] < 128) continue;
      rs.push(data[i]);
      gs.push(data[i + 1]);
      bs.push(data[i + 2]);
    }
  }
  const median = (v: number[]) => {
    if (v.length === 0) return 255;
    v.sort((a, b) => a - b);
    return v[v.length >> 1];
  };
  return [median(rs), median(gs), median(bs)];
}

/** Trim fully transparent margins (keeping `pad` px) and export as PNG. */
export function cropToInk(canvas: HTMLCanvasElement, pad = 6, maxWidth = 1400): { dataUrl: string; aspect: number } | null {
  const ctx = canvas.getContext("2d")!;
  const { width: w, height: h } = canvas;
  const data = ctx.getImageData(0, 0, w, h).data;
  let x0 = w;
  let y0 = h;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (data[(y * w + x) * 4 + 3] > 10) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return null;
  x0 = Math.max(0, x0 - pad);
  y0 = Math.max(0, y0 - pad);
  x1 = Math.min(w - 1, x1 + pad);
  y1 = Math.min(h - 1, y1 + pad);
  const cw = x1 - x0 + 1;
  const ch = y1 - y0 + 1;
  const k = Math.min(1, maxWidth / cw);
  const out = document.createElement("canvas");
  out.width = Math.max(1, Math.round(cw * k));
  out.height = Math.max(1, Math.round(ch * k));
  const octx = out.getContext("2d")!;
  octx.imageSmoothingQuality = "high";
  octx.drawImage(canvas, x0, y0, cw, ch, 0, 0, out.width, out.height);
  return { dataUrl: out.toDataURL("image/png"), aspect: out.height / out.width };
}
