import React, { useMemo } from "react";
import { sanitizeDiagramSvg, type DiagramSpec } from "@shared/safeDiagram";

const ALLOWED_TAGS = new Set([
  "svg",
  "g",
  "defs",
  "marker",
  "line",
  "rect",
  "circle",
  "ellipse",
  "polygon",
  "polyline",
  "path",
  "text",
  "tspan",
]);

const ATTR_TO_REACT: Record<string, string> = {
  viewbox: "viewBox",
  width: "width",
  height: "height",
  x: "x",
  y: "y",
  dx: "dx",
  dy: "dy",
  x1: "x1",
  y1: "y1",
  x2: "x2",
  y2: "y2",
  cx: "cx",
  cy: "cy",
  r: "r",
  rx: "rx",
  ry: "ry",
  d: "d",
  points: "points",
  fill: "fill",
  stroke: "stroke",
  "stroke-width": "strokeWidth",
  "stroke-dasharray": "strokeDasharray",
  "stroke-linecap": "strokeLinecap",
  "stroke-linejoin": "strokeLinejoin",
  opacity: "opacity",
  "fill-opacity": "fillOpacity",
  "stroke-opacity": "strokeOpacity",
  transform: "transform",
  "text-anchor": "textAnchor",
  "dominant-baseline": "dominantBaseline",
  "font-size": "fontSize",
  "font-weight": "fontWeight",
  "font-family": "fontFamily",
  "font-style": "fontStyle",
  id: "id",
  refx: "refX",
  refy: "refY",
  markerwidth: "markerWidth",
  markerheight: "markerHeight",
  markerunits: "markerUnits",
  orient: "orient",
  "marker-end": "markerEnd",
  "marker-start": "markerStart",
  "marker-mid": "markerMid",
  preserveaspectratio: "preserveAspectRatio",
};

const SAFE_URL_REF = /^url\(#([a-zA-Z0-9_-]+)\)$/;
const SAFE_TRANSFORM = /^(?:\s*(?:translate|rotate|scale|skewX|skewY|matrix)\(\s*[-+0-9.,\s]+\s*\))+$/;
const SAFE_VIEWBOX = /^\s*[-+]?\d*\.?\d+(?:[\s,]+[-+]?\d*\.?\d+){3}\s*$/;
const SAFE_COLOR = /^(?:none|transparent|currentColor|#[0-9a-fA-F]{3,8}|(?:rgb|hsl)a?\([\d.,%\s]+\)|[a-zA-Z]{3,20})$/;

function sanitizeAttr(name: string, value: string, idPrefix: string): string | null {
  const v = value.trim();
  if (!v || v.length > 2000) return null;
  if (/javascript:|data:|expression\(/i.test(v)) return null;

  if (name === "id") {
    return /^[a-zA-Z0-9_-]{1,48}$/.test(v) ? `${idPrefix}${v}` : null;
  }
  if (name === "marker-end" || name === "marker-start" || name === "marker-mid") {
    const m = SAFE_URL_REF.exec(v);
    return m ? `url(#${idPrefix}${m[1]})` : null;
  }
  if (name === "transform") {
    return SAFE_TRANSFORM.test(v) ? v : null;
  }
  if (name === "viewbox") {
    return SAFE_VIEWBOX.test(v) ? v : null;
  }
  if (name === "fill" || name === "stroke") {
    if (SAFE_COLOR.test(v)) return v;
    const m = SAFE_URL_REF.exec(v);
    return m ? `url(#${idPrefix}${m[1]})` : null;
  }
  return v;
}

function buildReactNode(node: Node, key: string, idPrefix: string, depth: number): React.ReactNode {
  if (depth > 16) return null;
  if (node.nodeType === Node.TEXT_NODE) {
    return node.textContent;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return null;

  const el = node as Element;
  const tag = el.tagName.toLowerCase();
  if (!ALLOWED_TAGS.has(tag)) return null;

  const props: Record<string, unknown> = { key };
  for (const attr of Array.from(el.attributes)) {
    const lower = attr.name.toLowerCase();
    const reactName = ATTR_TO_REACT[lower];
    if (!reactName) continue;
    const safeVal = sanitizeAttr(lower, attr.value, idPrefix);
    if (safeVal !== null) props[reactName] = safeVal;
  }

  if (tag === "svg") {
    if (!props.viewBox) props.viewBox = "0 0 480 220";
    delete props.width;
    delete props.height;
    props.className = "mx-auto block h-auto max-h-[320px] w-full max-w-[540px]";
    props.role = "img";
  }

  const children: React.ReactNode[] = [];
  let childIdx = 0;
  for (const child of Array.from(el.childNodes)) {
    const rendered = buildReactNode(child, `${key}-${childIdx++}`, idPrefix, depth + 1);
    if (rendered !== null && rendered !== undefined && rendered !== "") {
      children.push(rendered);
    }
  }

  return React.createElement(tag, props, children.length > 0 ? children : undefined);
}

interface SafeDiagramProps {
  diagram?: DiagramSpec | null;
  className?: string;
}

/**
 * Renders an AI-generated geometric SVG diagram as pure React SVG elements (zero dangerouslySetInnerHTML).
 * Silently omits itself if the SVG is missing, malformed, or fails strict allowlist validation.
 */
export const SafeDiagram: React.FC<SafeDiagramProps> = ({ diagram, className = "" }) => {
  const idPrefix = useMemo(() => `dg-${Math.random().toString(36).slice(2, 8)}-`, []);

  const svgElement = useMemo(() => {
    if (!diagram?.svg) return null;
    const clean = sanitizeDiagramSvg(diagram.svg);
    if (!clean || typeof DOMParser === "undefined") return null;

    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(clean, "image/svg+xml");
      if (doc.querySelector("parsererror")) return null;
      const root = doc.documentElement;
      if (!root || root.tagName.toLowerCase() !== "svg") return null;
      return buildReactNode(root, "svg-root", idPrefix, 0);
    } catch {
      return null;
    }
  }, [diagram?.svg, idPrefix]);

  if (!svgElement) return null;

  return (
    <figure
      className={`my-4 overflow-hidden rounded-2xl border border-[#A070A1]/25 bg-white shadow-xs ${className}`}
    >
      <div className="flex items-center justify-between border-b border-[#F8E7E7] bg-[#FDF3F3]/80 px-4 py-2">
        <span className="text-[10.5px] font-bold uppercase tracking-wider text-[#A070A1]">
          Visual Diagram
        </span>
        {diagram?.title && (
          <figcaption className="truncate text-[12px] font-semibold text-[#724060]">
            {diagram.title}
          </figcaption>
        )}
      </div>
      <div className="bg-white p-4">{svgElement}</div>
    </figure>
  );
};

