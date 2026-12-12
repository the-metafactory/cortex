export const WALL_PANEL_IDS = ["needs-you", "now", "coming-up", "live-work", "exceptions", "missions", "goals", "projects"] as const;
export const WALL_PRESETS = ["operational", "strategic", "overview"] as const;

export type WallPanelId = typeof WALL_PANEL_IDS[number];
export type WallPreset = typeof WALL_PRESETS[number];
export interface WallRectangle { id: WallPanelId; x: number; y: number; w: number; h: number }
export interface WallLayout { id: string; name: string; preset: WallPreset; panels: WallRectangle[] }
export interface WallLayoutDocument { version: 1; revision: string; active: string; layouts: WallLayout[] }
export type WallLayoutRequest = { displayId: string } & (
  | { op: "read" }
  | { op: "save"; requestId: string; document: WallLayoutDocument }
);
export interface WallLayoutResponse { document: WallLayoutDocument; presets: Record<WallPreset, WallRectangle[]> }
