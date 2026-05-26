// Derive a 4-color palette from a single brand primary, so the runtime can
// retheme the whole UI from one color picker.
//
//   primary       → solid buttons, progress bar, active borders
//   primaryDark   → hover state on buttons
//   accent        → soft tint backgrounds (filled pills, bot bubble)
//   textDark      → readable dark text on tinted backgrounds

export interface Palette {
  primary: string;
  primaryDark: string;
  accent: string;
  textDark: string;
}

export function generatePalette(hex: string): Palette {
  const hsl = hexToHsl(hex);
  return {
    primary: hex,
    primaryDark: hslToHex({ ...hsl, l: clamp(hsl.l - 10, 5, 95) }),
    // Tinted background — very light, like Tailwind's emerald-50.
    // Slightly desaturate so dark text stays readable on top.
    accent: hslToHex({ ...hsl, l: 96, s: clamp(hsl.s * 0.45, 10, 50) }),
    textDark: hslToHex({ ...hsl, l: clamp(hsl.l - 30, 15, 35), s: clamp(hsl.s, 35, 85) }),
  };
}

export function applyPaletteToRoot(palette: Palette): void {
  // Tailwind expects RGB triplets (space-separated channels), not HEX, when
  // using the `rgb(var(--*) / <alpha-value>)` color pattern. Convert each
  // palette HEX to "R G B" form before setting on :root.
  const root = document.documentElement;
  const set = (name: string, hex: string) => {
    const { r, g, b } = hexToRgb(hex);
    root.style.setProperty(name, `${r} ${g} ${b}`);
  };
  set("--zen-primary", palette.primary);
  set("--zen-primary-dark", palette.primaryDark);
  set("--zen-accent", palette.accent);
  set("--zen-text-dark", palette.textDark);
}

// --- color math -------------------------------------------------------------

interface HSL {
  h: number; // 0-360
  s: number; // 0-100
  l: number; // 0-100
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const clean = hex.replace("#", "");
  const full =
    clean.length === 3
      ? clean.split("").map((c) => c + c).join("")
      : clean.padEnd(6, "0");
  const num = parseInt(full, 16);
  return { r: (num >> 16) & 255, g: (num >> 8) & 255, b: num & 255 };
}

function rgbToHex(r: number, g: number, b: number): string {
  const toHex = (n: number) => Math.round(clamp(n, 0, 255)).toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function hexToHsl(hex: string): HSL {
  const { r, g, b } = hexToRgb(hex);
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  let h = 0, s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case rn: h = ((gn - bn) / d + (gn < bn ? 6 : 0)); break;
      case gn: h = ((bn - rn) / d + 2); break;
      case bn: h = ((rn - gn) / d + 4); break;
    }
    h /= 6;
  }
  return { h: h * 360, s: s * 100, l: l * 100 };
}

function hslToHex({ h, s, l }: HSL): string {
  const sNorm = s / 100, lNorm = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = sNorm * Math.min(lNorm, 1 - lNorm);
  const f = (n: number) =>
    lNorm - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return rgbToHex(f(0) * 255, f(8) * 255, f(4) * 255);
}
