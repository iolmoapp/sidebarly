import type { PluginTheme } from "@getpaseo/plugin";
import type { SidebarDensity } from "../shared/settings";

export interface SidebarPalette {
  readonly isDark: boolean;
  readonly surface0: string;
  readonly surface1: string;
  readonly surface2: string;
  readonly border: string;
  readonly foreground: string;
  readonly foregroundMuted: string;
  readonly foregroundDim: string;
  readonly accent: string;
  readonly accentForeground: string;
  readonly statusSuccess: string;
  readonly statusWarning: string;
  readonly statusDanger: string;
  readonly statusRunning: string;
  readonly guide: string;
  readonly hover: string;
  readonly pressed: string;
  readonly activeFill: string;
  readonly activeBorder: string;
  readonly activeBar: string;
  readonly dotIdle: string;
  readonly dotClosed: string;
  readonly chipBg: string;
}

export interface SidebarGeometry {
  readonly rowHeight: number;
  readonly rowPadY: number;
  readonly rowGap: number;
  readonly projectGap: number;
  readonly sectionGap: number;
  readonly indentStep: number;
  readonly railBaseX: number;
  readonly fontSize: number;
  readonly projectFontSize: number;
  readonly subFontSize: number;
  readonly iconSize: number;
  readonly chevronSize: number;
}

function parseColorLuminance(color: string): number | null {
  const hex = color.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const raw = hex[1];
    const full =
      raw.length === 3
        ? raw[0] + raw[0] + raw[1] + raw[1] + raw[2] + raw[2]
        : raw;
    const r = parseInt(full.slice(0, 2), 16) / 255;
    const g = parseInt(full.slice(2, 4), 16) / 255;
    const b = parseInt(full.slice(4, 6), 16) / 255;
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  const rgb = color.trim().match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (rgb) {
    const r = Number(rgb[1]) / 255;
    const g = Number(rgb[2]) / 255;
    const b = Number(rgb[3]) / 255;
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  return null;
}

export function buildPalette(theme: PluginTheme): SidebarPalette {
  const c = theme.colors;
  const lum = parseColorLuminance(c.surface0);
  const isDark = lum === null ? true : lum < 0.5;

  return {
    isDark,
    surface0: c.surface0,
    surface1: c.surface1,
    surface2: c.surface2,
    border: c.border,
    foreground: c.foreground,
    foregroundMuted: c.foregroundMuted,
    foregroundDim: isDark ? "rgba(255,255,255,0.42)" : "rgba(0,0,0,0.42)",
    accent: c.accent,
    accentForeground: c.accentForeground,
    statusSuccess: c.statusSuccess,
    statusWarning: c.statusWarning,
    statusDanger: c.statusDanger,
    statusRunning: isDark ? "#5caaf6" : "#268ae0",
    guide: isDark ? "rgba(255,255,255,0.09)" : "rgba(0,0,0,0.09)",
    hover: isDark ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.04)",
    pressed: isDark ? "rgba(255,255,255,0.09)" : "rgba(0,0,0,0.08)",
    activeFill: c.surface2,
    activeBorder: isDark ? "rgba(255,255,255,0.11)" : "rgba(0,0,0,0.11)",
    activeBar: c.foreground,
    dotIdle: isDark ? "rgba(255,255,255,0.34)" : "rgba(0,0,0,0.32)",
    dotClosed: isDark ? "rgba(255,255,255,0.18)" : "rgba(0,0,0,0.18)",
    chipBg: isDark ? "rgba(255,255,255,0.07)" : "rgba(0,0,0,0.06)",
  };
}

export function buildGeometry(
  theme: PluginTheme,
  density: SidebarDensity,
  compact: boolean,
): SidebarGeometry {
  const baseFont = theme.fontSize?.base ?? 14;
  const scale = baseFont / 14;
  const touchBump = compact ? 6 : 0;

  if (density === "compact") {
    return {
      rowHeight: 28 + touchBump,
      rowPadY: 4,
      rowGap: 1,
      projectGap: 3,
      sectionGap: 8,
      indentStep: 18,
      railBaseX: 17,
      fontSize: Math.round(12.5 * scale),
      projectFontSize: Math.round(12.5 * scale),
      subFontSize: Math.round(11 * scale),
      iconSize: 14,
      chevronSize: 12,
    };
  }

  if (density === "relaxed") {
    return {
      rowHeight: 36 + touchBump,
      rowPadY: 7,
      rowGap: 2,
      projectGap: 5,
      sectionGap: 14,
      indentStep: 22,
      railBaseX: 17,
      fontSize: Math.round(14 * scale),
      projectFontSize: Math.round(14 * scale),
      subFontSize: Math.round(11.5 * scale),
      iconSize: 16,
      chevronSize: 13,
    };
  }

  return {
    rowHeight: 32 + touchBump,
    rowPadY: 5,
    rowGap: 2,
    projectGap: 4,
    sectionGap: 10,
    indentStep: 20,
    railBaseX: 17,
    fontSize: Math.round(13.5 * scale),
    projectFontSize: Math.round(13.5 * scale),
    subFontSize: Math.round(11 * scale),
    iconSize: 15,
    chevronSize: 13,
  };
}
