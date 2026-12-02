// Builds inflight's square app icon from the gaia-icons Airplane02 glyph: an SVG favicon plus the raster sizes
// Safari and install surfaces ask for. Run `pnpm icon` after changing the tile (rsvg-convert draws the PNGs).
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Airplane02Icon } from "@theexperiencecompany/gaia-icons/solid-rounded";

const SIZE = 512;
const PLANE = 288;
const PLANE_AT = (SIZE - PLANE) / 2;

/** The plane is laid in white on the tile; gaia-icons fills with currentColor, so swap it after rendering. */
const plane = renderToStaticMarkup(
  createElement(Airplane02Icon, { size: PLANE, x: PLANE_AT, y: PLANE_AT }),
).replaceAll('fill="currentColor"', 'fill="#fff"');

interface TileOptions {
  /** Transparent margin around the tile, so the drop shadow and rounded corners have room in a favicon. */
  inset: number;
  radius: number;
  shadow: boolean;
  rim: boolean;
}

function tile({ inset, radius, shadow, rim }: TileOptions): string {
  const x = inset;
  const y = inset;
  const side = SIZE - inset * 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <title>inflight</title>
  <defs>
    <linearGradient id="sky" x1="0" y1="${y}" x2="0" y2="${y + side}" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#00c4fd"/>
      <stop offset="0.5" stop-color="#009bff"/>
      <stop offset="1" stop-color="#006cff"/>
    </linearGradient>
    <radialGradient id="gloss" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse"
      gradientTransform="translate(${SIZE / 2} ${y}) scale(${side * 0.72} ${side * 0.62})">
      <stop offset="0" stop-color="#fff" stop-opacity="0.26"/>
      <stop offset="0.45" stop-color="#fff" stop-opacity="0.07"/>
      <stop offset="1" stop-color="#fff" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="depth" x1="0" y1="${y + side * 0.45}" x2="0" y2="${y + side}" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#001b5e" stop-opacity="0"/>
      <stop offset="1" stop-color="#001b5e" stop-opacity="0.16"/>
    </linearGradient>
    <linearGradient id="rimLight" x1="0" y1="${y}" x2="0" y2="${y + side}" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#fff" stop-opacity="0.5"/>
      <stop offset="0.35" stop-color="#fff" stop-opacity="0.14"/>
      <stop offset="1" stop-color="#fff" stop-opacity="0.06"/>
    </linearGradient>
    <linearGradient id="topLight" x1="${x}" y1="0" x2="${x + side}" y2="0" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#fff" stop-opacity="0"/>
      <stop offset="0.5" stop-color="#fff" stop-opacity="0.34"/>
      <stop offset="1" stop-color="#fff" stop-opacity="0"/>
    </linearGradient>
    <clipPath id="tileClip">
      <rect x="${x}" y="${y}" width="${side}" height="${side}" rx="${radius}"/>
    </clipPath>${
      shadow
        ? `
    <filter id="drop" x="-20%" y="-20%" width="140%" height="150%">
      <feDropShadow dx="0" dy="6" stdDeviation="10" flood-color="#001b5e" flood-opacity="0.22"/>
    </filter>`
        : ""
    }
  </defs>
  <g${shadow ? ' filter="url(#drop)"' : ""}>
    <rect x="${x}" y="${y}" width="${side}" height="${side}" rx="${radius}" fill="url(#sky)"/>
    <g clip-path="url(#tileClip)">
      <rect x="${x}" y="${y}" width="${side}" height="${side}" fill="url(#gloss)"/>
      <rect x="${x}" y="${y}" width="${side}" height="${side}" fill="url(#depth)"/>
      <rect x="${x}" y="${y}" width="${side}" height="${Math.max(4, side * 0.014)}" fill="url(#topLight)"/>
    </g>${
      rim
        ? `
    <rect x="${x + 1}" y="${y + 1}" width="${side - 2}" height="${side - 2}" rx="${radius - 1}"
      fill="none" stroke="url(#rimLight)" stroke-width="${Math.max(1.5, side * 0.0035)}"/>`
        : ""
    }
  </g>
  <g filter="url(#planeDrop)">
    ${plane}
  </g>
  <defs>
    <filter id="planeDrop" x="-20%" y="-20%" width="140%" height="150%">
      <feDropShadow dx="0" dy="7" stdDeviation="9" flood-color="#0037b8" flood-opacity="0.14"/>
    </filter>
  </defs>
</svg>
`;
}

const favicon = tile({ inset: 20, radius: 108, shadow: true, rim: true });
const appIcon = tile({ inset: 0, radius: 0, shadow: false, rim: false });

writeFileSync(new URL("../public/favicon.svg", import.meta.url), favicon);
writeFileSync(new URL("../public/icon-512.png", import.meta.url), render(favicon, 512));
writeFileSync(new URL("../public/apple-touch-icon.png", import.meta.url), render(appIcon, 180));
writeFileSync(new URL("../public/favicon-32.png", import.meta.url), render(favicon, 32));

function render(svg: string, size: number): Buffer {
  const dir = mkdtempSync(join(tmpdir(), "inflight-icon-"));
  const source = join(dir, "icon.svg");
  writeFileSync(source, svg);
  try {
    return execFileSync("rsvg-convert", ["-w", String(size), "-h", String(size), source]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log("icon: public/favicon.svg, public/icon-512.png, public/apple-touch-icon.png, public/favicon-32.png");
