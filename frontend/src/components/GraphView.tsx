// ABOUTME: Interactive graph visualization using D3.js force simulation with SVG rendering.
// ABOUTME: Supports time filtering, path highlighting, taint coloring, radial layout, and export.

"use client";

import { useEffect, useRef, useCallback, useImperativeHandle, forwardRef } from "react";
import * as d3 from "d3";
import { sompiToKas, type AddressGraph, type GraphNode, type GraphEdge } from "@/lib/api";
import type { TaintMap } from "@/lib/graphAnalysis";
import { shortId } from "@/lib/analysis";
import { PALETTE } from "@/lib/gel";
import type { LayoutType } from "./GraphControls";

const C = {
  in: PALETTE.in, out: PALETTE.out, other: "#666666", covenant: PALETTE.covenant,
  ink: PALETTE.ink, named: "#d4d4d1", address: "#8f8f8c", script: "#707070", paper: PALETTE.gel,
};

export interface GraphViewHandle {
  exportSVG: () => string;
  exportPNG: () => Promise<Blob | null>;
  highlightPath: (nodeIds: string[], edgeIds: string[]) => void;
  applyTaint: (taint: TaintMap | null) => void;
  highlightSearch: (query: string) => void;
  clearHighlights: () => void;
}

interface GraphViewProps {
  graph: AddressGraph | null;
  onSelectNode: (node: GraphNode | null) => void;
  onSelectEdge: (edge: GraphEdge | null) => void;
  layout: LayoutType;
  labels: Record<string, string>;
  activeEdges: Set<string> | null;
}

interface SimNode extends d3.SimulationNodeDatum {
  id: string;
  data: GraphNode;
  radius: number;
  isP2sh: boolean;
}

interface SimEdge extends d3.SimulationLinkDatum<SimNode> {
  id: string;
  data: GraphEdge;
  color: string;
  width: number;
  label: string;
}

/** Area shows the KAS a party exchanged with the searched address. */
function nodeRadius(n: GraphNode, exchanged: number, largest: number): number {
  if (n.is_center) return 24;
  return 6 + 20 * Math.sqrt(exchanged / (largest || 1));
}

function edgeColor(e: GraphEdge, center: string): string {
  if (e.target === center) return C.in;
  if (e.source === center) return C.out;
  return C.other;
}

function nodeColor(n: GraphNode): string {
  if (n.is_center) return C.ink;
  if (n.addr_type === "covenant") return C.covenant;
  if (n.name) return C.named;
  return n.addr_type === "p2sh" ? C.script : C.address;
}

const PATTERN_LABELS: Record<string, string> = {
  fan_out: "Five or more outputs", fan_in: "Five or more input addresses", dust: "Dust",
};

/** The style sheet hides minor labels on screen, but does not reach an exported file. */
function exportCopy(svg: SVGSVGElement): SVGSVGElement {
  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.querySelectorAll(".minor-label").forEach((label) => label.remove());
  return clone;
}

const GraphView = forwardRef<GraphViewHandle, GraphViewProps>(function GraphView(
  { graph, onSelectNode, onSelectEdge, layout, labels, activeEdges },
  ref
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const gRef = useRef<SVGGElement | null>(null);
  const simulationRef = useRef<d3.Simulation<SimNode, SimEdge> | null>(null);
  const zoomRef = useRef<d3.ZoomBehavior<SVGSVGElement, unknown> | null>(null);
  const highlightRef = useRef<string | null>(null);
  const onSelectNodeRef = useRef(onSelectNode);
  const onSelectEdgeRef = useRef(onSelectEdge);
  const nodesDataRef = useRef<SimNode[]>([]);
  const edgesDataRef = useRef<SimEdge[]>([]);
  const minimapSvgRef = useRef<SVGSVGElement | null>(null);
  const minimapTransformRef = useRef<d3.ZoomTransform>(d3.zoomIdentity);

  const labelsRef = useRef(labels);
  labelsRef.current = labels;
  onSelectNodeRef.current = onSelectNode;
  onSelectEdgeRef.current = onSelectEdge;

  const updateMinimap = useCallback(() => {
    const mmSvg = minimapSvgRef.current;
    if (!mmSvg) return;
    const nodes = nodesDataRef.current;
    if (!nodes.length) return;
    // Compute bounds
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const n of nodes) {
      const x = n.x ?? 0, y = n.y ?? 0;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const pad = 40;
    minX -= pad; minY -= pad; maxX += pad; maxY += pad;
    const vw = maxX - minX || 1, vh = maxY - minY || 1;
    mmSvg.setAttribute("viewBox", `${minX} ${minY} ${vw} ${vh}`);
    // Render dots
    const mm = d3.select(mmSvg);
    mm.selectAll("circle").remove();
    for (const n of nodes) {
      mm.append("circle")
        .attr("cx", n.x ?? 0).attr("cy", n.y ?? 0)
        .attr("r", Math.max(vw, vh) * 0.006)
        .attr("fill", nodeColor(n.data))
        .attr("opacity", 0.7);
    }
  }, []);

  const updateMinimapViewport = useCallback((canvasW: number, canvasH: number) => {
    const mmSvg = minimapSvgRef.current;
    if (!mmSvg) return;
    const mm = d3.select(mmSvg);
    mm.select(".mm-viewport").remove();
    const t = minimapTransformRef.current;
    // Invert the visible rectangle corners from screen to graph coordinates
    const x0 = t.invertX(0), y0 = t.invertY(0);
    const x1 = t.invertX(canvasW), y1 = t.invertY(canvasH);
    mm.append("rect").attr("class", "mm-viewport")
      .attr("x", x0).attr("y", y0)
      .attr("width", x1 - x0).attr("height", y1 - y0)
      .attr("fill", "none").attr("stroke", C.ink).attr("stroke-width", (x1 - x0) * 0.008)
      .attr("rx", (x1 - x0) * 0.01).attr("opacity", 0.5);
  }, []);

  // Imperative methods for parent to control visuals
  useImperativeHandle(ref, () => ({
    exportSVG() {
      const svg = svgRef.current;
      if (!svg) return "";
      const clone = exportCopy(svg);
      return new XMLSerializer().serializeToString(clone);
    },
    async exportPNG() {
      const svg = svgRef.current;
      if (!svg) return null;
      const clone = exportCopy(svg);
      const svgData = new XMLSerializer().serializeToString(clone);
      const img = new Image();
      const blob = new Blob([svgData], { type: "image/svg+xml" });
      const url = URL.createObjectURL(blob);
      return new Promise<Blob | null>((resolve) => {
        img.onload = () => {
          const canvas = document.createElement("canvas");
          canvas.width = img.width * 2;
          canvas.height = img.height * 2;
          const ctx = canvas.getContext("2d")!;
          ctx.scale(2, 2);
          ctx.drawImage(img, 0, 0);
          canvas.toBlob(resolve, "image/png");
          URL.revokeObjectURL(url);
        };
        img.onerror = () => { resolve(null); URL.revokeObjectURL(url); };
        img.src = url;
      });
    },
    highlightPath(nodeIds, edgeIds) {
      const svg = svgRef.current;
      if (!svg) return;
      highlightRef.current = "tool"; // hovering must not undo the result
      const s = d3.select(svg);
      const nSet = new Set(nodeIds);
      const eSet = new Set(edgeIds);
      s.selectAll<SVGGElement, SimNode>(".node-group")
        .transition().duration(200)
        .style("opacity", (d) => nSet.has(d.id) ? 1 : 0.1);
      s.selectAll<SVGGElement, SimEdge>(".edge-group")
        .transition().duration(200)
        .style("opacity", (d) => eSet.has(d.id) ? 1 : 0.03);
    },
    applyTaint(taint) {
      const svg = svgRef.current;
      if (!svg) return;
      highlightRef.current = taint ? "tool" : null;
      const s = d3.select(svg);
      if (!taint) {
        s.selectAll(".node-group").transition().duration(200).style("opacity", 0.9);
        s.selectAll(".edge-group").transition().duration(200).style("opacity", 0.6);
        s.selectAll(".node-shape").attr("stroke", "").attr("stroke-width", "");
        return;
      }
      s.selectAll<SVGGElement, SimNode>(".node-group")
        .transition().duration(200)
        .style("opacity", (d) => (taint[d.id] ?? 0) > 0.001 ? 1 : 0.1);
      // Color by taint intensity
      s.selectAll<SVGGElement, SimNode>(".node-group").each(function (d) {
        const t = taint[d.id] ?? 0;
        if (t > 0.001) {
          d3.select(this).select(".node-shape")
            .attr("stroke", d3.interpolateYlOrRd(Math.min(t, 1)))
            .attr("stroke-width", 3);
        }
      });
      s.selectAll<SVGGElement, SimEdge>(".edge-group")
        .transition().duration(200)
        .style("opacity", (d) => {
          const srcT = taint[(d.source as SimNode).id] ?? 0;
          return srcT > 0.001 ? 0.8 : 0.03;
        });
    },
    highlightSearch(query) {
      const svg = svgRef.current;
      if (!svg) return;
      highlightRef.current = query ? "tool" : null;
      const s = d3.select(svg);
      if (!query) {
        s.selectAll(".node-group").transition().duration(150).style("opacity", 0.9);
        s.selectAll(".edge-group").transition().duration(150).style("opacity", 0.6);
        return;
      }
      const q = query.toLowerCase();
      const matching = new Set<string>();
      nodesDataRef.current.forEach((n) => {
        if (n.id.includes(q) || labelsRef.current[n.id]?.toLowerCase().includes(q) || n.data.label.toLowerCase().includes(q) ||
            (n.data.name && n.data.name.toLowerCase().includes(q))) {
          matching.add(n.id);
        }
      });
      s.selectAll<SVGGElement, SimNode>(".node-group")
        .transition().duration(150)
        .style("opacity", (d) => matching.has(d.id) ? 1 : 0.1);
      s.selectAll<SVGGElement, SimEdge>(".edge-group")
        .transition().duration(150)
        .style("opacity", (d) => {
          const src = (d.source as SimNode).id;
          const tgt = (d.target as SimNode).id;
          return matching.has(src) || matching.has(tgt) ? 0.8 : 0.03;
        });
    },
    clearHighlights() {
      const svg = svgRef.current;
      if (!svg) return;
      highlightRef.current = null;
      const s = d3.select(svg);
      s.selectAll(".node-group").transition().duration(150).style("opacity", 0.9);
      s.selectAll(".edge-group").transition().duration(150).style("opacity", 0.6);
      s.selectAll(".node-shape").attr("stroke", "").attr("stroke-width", "");
    },
  }));

  const highlightByFilter = useCallback((filter: string | null) => {
    const svg = svgRef.current;
    if (!svg) return;
    const s = d3.select(svg);
    if (highlightRef.current === filter || !filter) {
      highlightRef.current = null;
      s.selectAll<SVGGElement, SimNode>(".node-group").transition().duration(150).style("opacity", 0.9);
      s.selectAll<SVGGElement, SimEdge>(".edge-group").transition().duration(150).style("opacity", 0.6);
      return;
    }
    highlightRef.current = filter;
    const matchNode = (d: SimNode): boolean => {
      switch (filter) {
        case "p2pk": return !d.isP2sh && !d.data.is_center;
        case "p2sh": return d.data.addr_type === "p2sh";
        case "covenant": return d.data.addr_type === "covenant";
        case "named": return !!d.data.name;
        case "center": return d.data.is_center;
        case "fan_out": return d.data.patterns.includes("fan_out");
        case "fan_in": return d.data.patterns.includes("fan_in");
        case "dust": return d.data.patterns.includes("dust");
        default: return false;
      }
    };
    const matchEdge = (d: SimEdge): boolean => {
      switch (filter) {
        case "incoming": return d.color === C.in;
        case "outgoing": return d.color === C.out;
        case "other": return d.color === C.other;
        case "change": return d.data.is_change;
        default: {
          const src = d.source as SimNode;
          const tgt = d.target as SimNode;
          return matchNode(src) || matchNode(tgt);
        }
      }
    };
    const connectedNodeIds = new Set<string>();
    if (["incoming", "outgoing", "other", "change"].includes(filter)) {
      s.selectAll<SVGGElement, SimEdge>(".edge-group").each((d) => {
        if (matchEdge(d)) {
          connectedNodeIds.add((d.source as SimNode).id);
          connectedNodeIds.add((d.target as SimNode).id);
        }
      });
    }
    s.selectAll<SVGGElement, SimNode>(".node-group")
      .transition().duration(150)
      .style("opacity", (d) => {
        if (connectedNodeIds.size > 0) return connectedNodeIds.has(d.id) ? 1 : 0.1;
        return matchNode(d) ? 1 : 0.1;
      });
    s.selectAll<SVGGElement, SimEdge>(".edge-group")
      .transition().duration(150)
      .style("opacity", (d) => matchEdge(d) ? 1 : 0.05);
  }, []);

  useEffect(() => {
    if (!containerRef.current || !graph) return;
    if (simulationRef.current) { simulationRef.current.stop(); simulationRef.current = null; }
    highlightRef.current = null;

    const container = containerRef.current;
    const width = container.clientWidth;
    const height = container.clientHeight;
    d3.select(container).select("svg").remove();

    const svg = d3.select(container)
      .append("svg")
      .attr("width", width)
      .attr("height", height)
      .style("background", C.paper);

    svgRef.current = svg.node();

    // Arrow markers
    svg.append("defs").selectAll("marker")
      .data([C.in, C.out, C.other])
      .join("marker")
      .attr("id", (d) => `arrow-${d.replace("#", "")}`)
      .attr("viewBox", "0 -4 8 8")
      .attr("refX", 8).attr("refY", 0)
      .attr("markerWidth", 9).attr("markerHeight", 9).attr("markerUnits", "userSpaceOnUse")
      .attr("orient", "auto")
      .append("path").attr("d", "M0,-4L8,0L0,4").attr("fill", (d) => d);

    const g = svg.append("g");
    gRef.current = g.node();

    const zoom = d3.zoom<SVGSVGElement, unknown>()
      .scaleExtent([0.1, 8])
      .on("zoom", (event) => {
        g.attr("transform", event.transform);
        minimapTransformRef.current = event.transform;
        updateMinimapViewport(width, height);
      });
    svg.call(zoom);
    zoomRef.current = zoom;

    // Filter self-loops
    const filteredEdges = graph.edges.filter((e) => e.source !== e.target);

    const exchanged = new Map<string, number>();
    for (const e of filteredEdges) {
      const other = e.source === graph.center ? e.target : e.target === graph.center ? e.source : null;
      if (other) exchanged.set(other, (exchanged.get(other) ?? 0) + e.total_amount);
    }
    const largest = Math.max(0, ...exchanged.values());

    const nodes: SimNode[] = graph.nodes.map((n) => ({
      id: n.id,
      data: n,
      radius: nodeRadius(n, exchanged.get(n.id) ?? 0, largest),
      isP2sh: n.addr_type !== "p2pk",
      ...(n.is_center ? { fx: width / 2, fy: height / 2 } : {}),
    }));
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));

    const edges: SimEdge[] = filteredEdges.map((e) => ({
      id: e.id,
      source: nodeMap.get(e.source)!,
      target: nodeMap.get(e.target)!,
      data: e,
      color: edgeColor(e, graph.center),
      width: 1 + 4 * Math.sqrt(Math.min(1, e.total_amount / (largest || 1))),
      label: sompiToKas(e.total_amount),
    }));

    nodesDataRef.current = nodes;
    edgesDataRef.current = edges;

    // Edges
    const edgeGroup = g.append("g").attr("class", "edges")
      .selectAll<SVGGElement, SimEdge>("g").data(edges).join("g")
      .attr("class", "edge-group").style("opacity", 0.6).style("cursor", "pointer")
      .on("click", (event, d) => {
        event.stopPropagation();
        onSelectEdgeRef.current(d.data);
      });

    const edgeLines = edgeGroup.append("line")
      .attr("stroke", (d) => d.color)
      .attr("stroke-width", (d) => d.width)
      .attr("marker-end", (d) => `url(#arrow-${d.color.replace("#", "")})`);

    // Label only the largest flows. The rest show their amount in the details panel.
    const labelled = new Set([...edges].sort((a, b) => b.data.total_amount - a.data.total_amount).slice(0, 14));
    edgeGroup.filter((d) => labelled.has(d)).append("text")
      .text((d) => d.label)
      .attr("font-size", "11px").attr("fill", C.ink).attr("text-anchor", "middle").attr("dy", -6)
      .style("paint-order", "stroke").style("stroke", C.paper).style("stroke-width", "4px")
      .style("pointer-events", "none")
      .attr("class", "edge-label");

    // Nodes
    const nodeGroup = g.append("g").attr("class", "nodes")
      .selectAll<SVGGElement, SimNode>("g").data(nodes).join("g")
      .attr("class", "node-group").style("opacity", 0.9).style("cursor", "pointer")
      .on("mouseenter", (_event, d) => {
        if (highlightRef.current) return;
        edgeGroup.transition().duration(150)
          .style("opacity", (e) => {
            const src = (e.source as SimNode).id;
            const tgt = (e.target as SimNode).id;
            return src === d.id || tgt === d.id ? 1 : 0.1;
          });
      })
      .on("mouseleave", () => {
        if (!highlightRef.current) {
          edgeGroup.transition().duration(150)
            .style("opacity", (e) => !activeEdgesRef.current || activeEdgesRef.current.has(e.id) ? 0.6 : 0.04);
        }
      });

    // Drag
    const drag = d3.drag<SVGGElement, SimNode>()
      .on("start", (event, d) => {
        if (!event.active) simulation.alphaTarget(0.3).restart();
        d.fx = d.x; d.fy = d.y;
      })
      .on("drag", (event, d) => { d.fx = event.x; d.fy = event.y; })
      .on("end", (event, d) => {
        if (!event.active) simulation.alphaTarget(0);
        if (!d.data.is_center) { d.fx = null; d.fy = null; }
      });
    nodeGroup.call(drag);

    // Click handler — registered AFTER drag so it coexists
    nodeGroup.on("click", (event, d) => {
      event.stopPropagation();
      onSelectNodeRef.current(d.data);
      onSelectEdgeRef.current(null);
    });

    // Draw shapes
    nodeGroup.each(function (d) {
      const el = d3.select(this);
      if (d.isP2sh) {
        const s = d.radius * 1.4;
        el.append("rect").attr("class", "node-shape")
          .attr("width", s).attr("height", s)
          .attr("x", -s / 2).attr("y", -s / 2)
          .attr("transform", "rotate(45)")
          .attr("fill", nodeColor(d.data))
          .attr("stroke", C.paper).attr("stroke-width", 2);
      } else {
        el.append("circle").attr("class", "node-shape")
          .attr("r", d.radius)
          .attr("fill", nodeColor(d.data))
          .attr("stroke", C.paper).attr("stroke-width", 2);
      }
      if (d.data.patterns.length) {
        el.append("circle").attr("r", d.radius + 4).attr("fill", "none")
          .attr("stroke", nodeColor(d.data)).attr("stroke-dasharray", "2 3")
          .append("title").text(d.data.patterns.map((p) => PATTERN_LABELS[p] ?? p).join(", "));
      }
    });

    // Labels (with community labels override). Smaller unnamed parties show theirs on hover.
    const prominent = new Set([...nodes].sort((a, b) => b.radius - a.radius).slice(0, 18).map((n) => n.id));
    nodeGroup.append("text")
      .classed("minor-label", (d) => !prominent.has(d.id) && !d.data.name && !labels[d.id] && d.data.addr_type !== "covenant")
      .text((d) => labels[d.id] || d.data.name || (d.data.is_center ? "This address" : shortId(d.id)))
      .attr("font-size", "11px")
      .attr("font-weight", (d) => (d.data.is_center || d.data.name || labels[d.id]) ? 600 : 400)
      .attr("fill", C.ink)
      .attr("text-anchor", "middle")
      .attr("dy", (d) => d.radius + 14)
      .style("paint-order", "stroke")
      .style("stroke", C.paper)
      .style("stroke-width", "4px")
      .style("pointer-events", "none");

    svg.on("click", () => { onSelectNodeRef.current(null); onSelectEdgeRef.current(null); });

    // Force simulation
    const simulation = d3.forceSimulation<SimNode>(nodes)
      .force("link", d3.forceLink<SimNode, SimEdge>(edges).id((d) => d.id).distance(180))
      .force("charge", d3.forceManyBody<SimNode>().strength((d) => d.data.is_center ? -800 : -400))
      .force("collision", d3.forceCollide<SimNode>().radius((d) => d.radius + 20))
      .alphaDecay(0.02);

    if (layout === "radial") {
      simulation.force("center", null);
      simulation.force("radial", d3.forceRadial<SimNode>(Math.max(220, (nodes.length * 52) / (2 * Math.PI)), width / 2, height / 2)
        .strength((d) => d.data.is_center ? 0 : 0.9));
    } else {
      // A weak pull keeps parties without a visible link in the frame.
      simulation.force("x", d3.forceX(width / 2).strength(0.07));
      simulation.force("y", d3.forceY(height / 2).strength(0.07));
    }

    simulationRef.current = simulation;

    let tickCount = 0;
    const draw = () => {
      edgeLines
        .attr("x1", (d) => (d.source as SimNode).x!)
        .attr("y1", (d) => (d.source as SimNode).y!)
        .attr("x2", (d) => {
          const src = d.source as SimNode; const tgt = d.target as SimNode;
          const dx = tgt.x! - src.x!; const dy = tgt.y! - src.y!;
          const dist = Math.sqrt(dx * dx + dy * dy) || 1;
          return tgt.x! - (dx / dist) * tgt.radius;
        })
        .attr("y2", (d) => {
          const src = d.source as SimNode; const tgt = d.target as SimNode;
          const dx = tgt.x! - src.x!; const dy = tgt.y! - src.y!;
          const dist = Math.sqrt(dx * dx + dy * dy) || 1;
          return tgt.y! - (dy / dist) * tgt.radius;
        });
      g.selectAll<SVGTextElement, SimEdge>(".edge-label")
        .attr("x", (d) => ((d.source as SimNode).x! + (d.target as SimNode).x!) / 2)
        .attr("y", (d) => ((d.source as SimNode).y! + (d.target as SimNode).y!) / 2);
      nodeGroup.attr("transform", (d) => `translate(${d.x},${d.y})`);
      if (++tickCount % 5 === 0) updateMinimap();
    };
    const fit = () => {
      const bounds = (g.node() as SVGGElement).getBBox();
      if (!bounds.width) return;
      const pad = 28;
      const legend = 48;
      const scale = Math.min(width / (bounds.width + pad * 2), (height - legend) / (bounds.height + pad * 2), 1.5);
      const tx = width / 2 - (bounds.x + bounds.width / 2) * scale;
      const ty = (height - legend) / 2 - (bounds.y + bounds.height / 2) * scale;
      svg.call(zoom.transform, d3.zoomIdentity.translate(tx, ty).scale(scale));
      updateMinimap();
      updateMinimapViewport(width, height);
    };

    // Settle before the first paint so that the network opens still and in frame.
    simulation.stop().tick(nodes.length > 400 ? 60 : 260);
    draw();
    fit();
    simulation.on("tick", draw);

    // Keep the network centered when the details panel changes the available width.
    let shownWidth = width;
    const resize = new ResizeObserver(([entry]) => {
      const next = entry.contentRect.width;
      if (!next || next === shownWidth) return;
      svg.attr("width", next);
      const view = d3.zoomTransform(svg.node()!);
      svg.call(zoom.transform, d3.zoomIdentity.translate(view.x + (next - shownWidth) / 2, view.y).scale(view.k));
      shownWidth = next;
      updateMinimapViewport(next, height);
    });
    resize.observe(container);

    return () => {
      resize.disconnect();
      simulation.stop();
      simulationRef.current = null;
      d3.select(container).select("svg").remove();
      svgRef.current = null; gRef.current = null;
    };
  }, [graph, layout, labels, updateMinimap, updateMinimapViewport]);

  // During playback, dim everything that has not happened yet.
  const activeEdgesRef = useRef(activeEdges);
  activeEdgesRef.current = activeEdges;

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const reached = new Set(edgesDataRef.current.filter((d) => !activeEdges || activeEdges.has(d.id))
      .flatMap((d) => [(d.source as SimNode).id, (d.target as SimNode).id]));
    d3.select(svg).selectAll<SVGGElement, SimEdge>(".edge-group")
      .style("opacity", (d) => (!activeEdges || activeEdges.has(d.id) ? 0.6 : 0.03));
    d3.select(svg).selectAll<SVGGElement, SimNode>(".node-group")
      .style("opacity", (d) => (!activeEdges || reached.has(d.id) || d.data.is_center ? 0.9 : 0.05));
  }, [activeEdges]);

  return (
    <div className="graph">
      <div ref={containerRef} className="graph-canvas" />
      {/* Legend */}
      {graph && (
        <div className="graph-legend" role="group" aria-label="Highlight">
          {([
            ["incoming", "Received", C.in, "line"], ["outgoing", "Sent", C.out, "line"],
            ["other", "Between others", C.other, "line"], ["covenant", "Covenant", C.covenant, "diamond"],
            ["p2sh", "Script address", C.script, "diamond"], ["named", "Named", C.named, "dot"],
            ["fan_out", PATTERN_LABELS.fan_out, C.address, "ring"], ["fan_in", PATTERN_LABELS.fan_in, C.address, "ring"],
          ] as const).filter(([key]) => !["fan_out", "fan_in"].includes(key)
            || graph.nodes.some((n) => n.patterns.includes(key))).map(([key, label, color, shape]) => (
            <button key={key} onClick={() => highlightByFilter(key)}>
              <span className={`swatch swatch-${shape}`} style={{ color }} aria-hidden="true" />{label}
            </button>
          ))}
        </div>
      )}
      {/* Minimap — D3-managed, updates on simulation tick */}
      {graph && (
        <div className="minimap" aria-hidden="true">
          <svg ref={minimapSvgRef} preserveAspectRatio="xMidYMid meet" />
        </div>
      )}
    </div>
  );
});

export default GraphView;
