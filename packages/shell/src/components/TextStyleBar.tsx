// Formatting bar for Edit PDF text (Add text and editing a run): font,
// size, bold / italic / underline, alignment, colour.
import { AlignCenter, AlignLeft, AlignRight, Bold, Italic, Underline } from "lucide-react";
import { t } from "../i18n";
import type { TextStyle } from "../telos";

const SIZES = [6, 7, 8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 32, 36, 48, 64, 72];
export const TEXT_COLORS: [number, number, number][] = [
  [0, 0, 0],
  [85, 85, 85],
  [26, 63, 143],
  [198, 40, 40],
  [46, 125, 50],
];

const hex = (c: [number, number, number]) => `#${c.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
const fromHex = (h: string): [number, number, number] => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
const same = (a: [number, number, number], b: [number, number, number]) => a.every((v, i) => v === b[i]);

/** CSS for previewing a style in the composer (fonts approximate the PDF's). */
export function previewCss(style: TextStyle, scale: number, documentFont?: string): React.CSSProperties {
  const family =
    style.font === "times"
      ? '"Times New Roman", Times, serif'
      : style.font === "courier"
        ? '"Courier New", Courier, monospace'
        : style.font === "match" && documentFont
          ? `"${documentFont.replace(/^[A-Z]{6}\+/, "").split(/[-,]/)[0].replace(/([a-z])([A-Z])/g, "$1 $2")}", Helvetica, Arial, sans-serif`
          : "Helvetica, Arial, sans-serif";
  return {
    fontFamily: family,
    fontSize: Math.max(8, style.size * scale),
    lineHeight: 1.25,
    color: `rgb(${style.rgb.join(",")})`,
    fontWeight: style.bold ? 700 : 400,
    fontStyle: style.italic ? "italic" : "normal",
    textDecoration: style.underline ? "underline" : "none",
    textAlign: style.align,
  };
}

export default function TextStyleBar({
  style,
  onChange,
  documentFont,
}: {
  style: TextStyle;
  onChange: (s: TextStyle) => void;
  /** Name of the matched document font, shown in the font menu. */
  documentFont?: string | null;
}) {
  const set = (patch: Partial<TextStyle>) => onChange({ ...style, ...patch });
  const sizes = SIZES.includes(Math.round(style.size * 2) / 2) ? SIZES : [...SIZES, Math.round(style.size * 2) / 2].sort((a, b) => a - b);
  const matchLabel = documentFont
    ? `${t("Document font")} (${documentFont.replace(/^[A-Z]{6}\+/, "")})`
    : t("Document font");
  return (
    <div className="text-style-bar" onPointerDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
      <select
        title={t("Font")}
        value={style.font}
        onChange={(e) => set({ font: e.target.value as TextStyle["font"] })}
      >
        {style.likeIndex != null && <option value="match">{matchLabel}</option>}
        <option value="helvetica">Helvetica</option>
        <option value="times">Times</option>
        <option value="courier">Courier</option>
      </select>
      <select
        title={t("Font size")}
        value={Math.round(style.size * 2) / 2}
        onChange={(e) => set({ size: Number(e.target.value) })}
      >
        {sizes.map((n) => (
          <option key={n} value={n}>
            {n} pt
          </option>
        ))}
      </select>
      <div className="tsb-group">
        <button className={style.bold ? "on" : ""} title={t("Bold")} onClick={() => set({ bold: !style.bold })}>
          <Bold size={14} />
        </button>
        <button className={style.italic ? "on" : ""} title={t("Italic")} onClick={() => set({ italic: !style.italic })}>
          <Italic size={14} />
        </button>
        <button
          className={style.underline ? "on" : ""}
          title={t("Underline")}
          onClick={() => set({ underline: !style.underline })}
        >
          <Underline size={14} />
        </button>
      </div>
      <div className="tsb-group">
        {(
          [
            ["left", AlignLeft, "Align left"],
            ["center", AlignCenter, "Centre"],
            ["right", AlignRight, "Align right"],
          ] as const
        ).map(([a, Icon, label]) => (
          <button key={a} className={style.align === a ? "on" : ""} title={t(label)} onClick={() => set({ align: a })}>
            <Icon size={14} />
          </button>
        ))}
      </div>
      <div className="swatch-row">
        {TEXT_COLORS.map((c) => (
          <button
            key={c.join()}
            className={`swatch ${same(style.rgb, c) ? "on" : ""}`}
            style={{ background: `rgb(${c.join(",")})` }}
            title={t("Colour")}
            onClick={() => set({ rgb: c })}
          />
        ))}
        <label className={`swatch swatch-custom ${TEXT_COLORS.some((c) => same(c, style.rgb)) ? "" : "on"}`} title={t("Other colour")}>
          <input type="color" value={hex(style.rgb)} onChange={(e) => set({ rgb: fromHex(e.target.value) })} />
        </label>
      </div>
    </div>
  );
}
