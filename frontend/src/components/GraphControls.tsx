// ABOUTME: Tools for the network view: layout, path finding, taint tracing, search and image export.
// ABOUTME: Time and protocol filters live above the tabs because they apply to every view.

"use client";

export type LayoutType = "force" | "radial";
export type ToolMode = "select" | "path" | "taint";

interface GraphControlsProps {
  layout: LayoutType;
  onLayoutChange: (layout: LayoutType) => void;
  toolMode: ToolMode;
  onToolModeChange: (mode: ToolMode) => void;
  hint: string;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  onExportSVG: () => void;
  onExportPNG: () => void;
  shown: number;
  total: number;
  showAll: boolean;
  onShowAllChange: (all: boolean) => void;
}

const TOOLS: [ToolMode, string][] = [["select", "Select"], ["path", "Find path"], ["taint", "Trace funds"]];

export default function GraphControls(props: GraphControlsProps) {
  return (
    <div className="graph-controls">
      <div className="segments" role="group" aria-label="Tool">
        {TOOLS.map(([mode, label]) => (
          <button key={mode} aria-pressed={props.toolMode === mode} onClick={() => props.onToolModeChange(mode)}>{label}</button>
        ))}
      </div>
      <div className="segments" role="group" aria-label="Layout">
        <button aria-pressed={props.layout === "force"} onClick={() => props.onLayoutChange("force")}>Clusters</button>
        <button aria-pressed={props.layout === "radial"} onClick={() => props.onLayoutChange("radial")}>Ring</button>
      </div>
      <input type="search" className="input" placeholder="Find in network" aria-label="Find in network"
        value={props.searchQuery} onChange={(e) => props.onSearchChange(e.target.value)} />
      <button className="button" onClick={props.onExportSVG}>Save SVG</button>
      <button className="button" onClick={props.onExportPNG}>Save PNG</button>
      <p className="muted" role="status">
        {props.hint && <>{props.hint} </>}
        {(
          props.total > props.shown || props.showAll ? (
            <>
              {props.showAll ? `Showing all ${props.total.toLocaleString("en-US")} parties. ` : `Showing the ${props.shown} largest of ${props.total.toLocaleString("en-US")} parties. `}
              <button className="link" onClick={() => props.onShowAllChange(!props.showAll)}>{props.showAll ? "Show largest" : "Show all"}</button>
            </>
          ) : !props.hint && `${props.total} parties`
        )}
      </p>
    </div>
  );
}
