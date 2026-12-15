import React, { useEffect, useId, useMemo, useState } from "react";
import { sanitizeMermaidDiagram, type DiagramSpec } from "@shared/safeDiagram";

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
  "style",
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
  "alignment-baseline": "alignmentBaseline",
  "font-size": "fontSize",
  "font-weight": "fontWeight",
  "font-family": "fontFamily",
  "font-style": "fontStyle",
  class: "className",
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

function sanitizeAttrValue(name: string, value: string): string | null {
  const v = value.trim();
  if (!v || v.length > 4000) return null;
  if (/javascript:|vbscript:|data:|expression\(/i.test(v)) return null;
  if (name === "marker-end" || name === "marker-start" || name === "marker-mid") {
    return /^url\(#[^)]+\)$/.test(v) ? v : null;
  }
  return v;
}

function svgDomToReact(node: Node, key: string, depth: number): React.ReactNode {
  if (depth > 24) return null;
  if (node.nodeType === Node.TEXT_NODE) return node.textContent;
  if (node.nodeType !== Node.ELEMENT_NODE) return null;

  const el = node as Element;
  const tag = el.tagName.toLowerCase();
  if (!ALLOWED_TAGS.has(tag)) return null;

  // For <style>, only allow plain CSS without external URLs or @import
  if (tag === "style") {
    const css = el.textContent ?? "";
    if (/url\s*\(|@import|expression\s*\(|javascript:/i.test(css)) return null;
    return React.createElement("style", { key }, css);
  }

  const props: Record<string, unknown> = { key };
  for (const attr of Array.from(el.attributes)) {
    const lower = attr.name.toLowerCase();
    if (lower.startsWith("on")) continue;
    const reactName = ATTR_TO_REACT[lower];
    if (!reactName) continue;
    const safeVal = sanitizeAttrValue(lower, attr.value);
    if (safeVal !== null) props[reactName] = safeVal;
  }

  if (tag === "svg") {
    delete props.width;
    delete props.height;
    props.className = "mx-auto block h-auto max-h-[380px] w-full max-w-[680px]";
    props.role = "img";
  }

  const children: React.ReactNode[] = [];
  let idx = 0;
  for (const child of Array.from(el.childNodes)) {
    const rendered = svgDomToReact(child, `${key}-${idx++}`, depth + 1);
    if (rendered !== null && rendered !== undefined && rendered !== "") {
      children.push(rendered);
    }
  }

  return React.createElement(tag, props, children.length > 0 ? children : undefined);
}

let mermaidInitialized = false;

interface SafeDiagramProps {
  diagram?: DiagramSpec | null;
  className?: string;
}

/**
 * Renders an AI-generated Mermaid diagram using Mermaid's automatic layout engine (strict security,
 * pure SVG labels, no foreignObject, pure React elements with zero raw HTML injection). Silently hides itself if syntax is invalid.
 */
export const SafeDiagram: React.FC<SafeDiagramProps> = ({ diagram, className = "" }) => {
  const reactId = useId().replace(/[^a-zA-Z0-9]/g, "");
  const cleanCode = useMemo(() => sanitizeMermaidDiagram(diagram?.mermaid), [diagram?.mermaid]);
  const [svgElement, setSvgElement] = useState<React.ReactNode>(null);

  useEffect(() => {
    let cancelled = false;
    if (!cleanCode) {
      setSvgElement(null);
      return;
    }

    (async () => {
      try {
        const mod = await import("mermaid");
        const mermaid = mod.default;
        if (!mermaidInitialized) {
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: "strict",
            htmlLabels: false,
            flowchart: { htmlLabels: false, curve: "basis", padding: 14, nodeSpacing: 40, rankSpacing: 44 },
            theme: "base",
            themeVariables: {
              primaryColor: "#FDF3F3",
              primaryBorderColor: "#724060",
              primaryTextColor: "#724060",
              secondaryColor: "#F8E7E7",
              secondaryBorderColor: "#A070A1",
              secondaryTextColor: "#724060",
              tertiaryColor: "#FFFFFF",
              lineColor: "#A070A1",
              textColor: "#724060",
              fontFamily: "Inter, system-ui, -apple-system, sans-serif",
              fontSize: "13px",
            },
          });
          mermaidInitialized = true;
        }

        const { svg } = await mermaid.render(`mmd-${reactId}-${Date.now().toString(36)}`, cleanCode);
        if (cancelled) return;

        const parser = new DOMParser();
        const doc = parser.parseFromString(svg, "image/svg+xml");
        if (doc.querySelector("parsererror")) {
          setSvgElement(null);
          return;
        }
        const root = doc.documentElement;
        if (!root || root.tagName.toLowerCase() !== "svg") {
          setSvgElement(null);
          return;
        }
        setSvgElement(svgDomToReact(root, "mmd-svg", 0));
      } catch {
        // Invalid Mermaid syntax from LLM: hide silently rather than showing a broken box
        if (!cancelled) setSvgElement(null);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [cleanCode, reactId]);

  if (!cleanCode || !svgElement) return null;

  return (
    <figure
      className={`my-4 overflow-hidden rounded-2xl border border-[#A070A1]/25 bg-white shadow-xs ${className}`}
    >
      <div className="flex items-center justify-between gap-3 border-b border-[#F8E7E7] bg-[#FDF3F3]/80 px-4 py-2">
        <span className="shrink-0 text-[10.5px] font-bold uppercase tracking-wider text-[#A070A1]">
          Concept Diagram
        </span>
        {diagram?.title && (
          <figcaption className="truncate text-[12px] font-semibold text-[#724060]">
            {diagram.title}
          </figcaption>
        )}
      </div>
      <div className="overflow-x-auto bg-white p-4">{svgElement}</div>
    </figure>
  );
};
