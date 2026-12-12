import { z } from "zod";
import { WALL_PANEL_IDS, WALL_PRESETS } from "../../../desk-api/wire/wall-layout";
import type { WallLayoutDocument, WallPanelId, WallRectangle, WallLayoutResponse } from "../../../desk-api";
import { wallId } from "./wall-audience";

const panel = (id: WallPanelId, x: number, y: number, w: number, h: number): WallRectangle => ({ id, x, y, w, h });
const top = (h: number) => [panel("needs-you", 0, 0, 4, h), panel("now", 4, 0, 4, h), panel("coming-up", 8, 0, 4, h)];
const strategy = (y: number, h: number) => [panel("missions", 0, y, 4, h), panel("goals", 4, y, 4, h), panel("projects", 8, y, 4, h)];

export function layoutPresets(): WallLayoutResponse["presets"] {
  return {
    operational: [...top(3), panel("live-work", 0, 3, 12, 3)],
    strategic: [...strategy(0, 3), panel("exceptions", 0, 3, 12, 3)],
    overview: [...top(2), panel("live-work", 0, 2, 6, 2), panel("exceptions", 6, 2, 6, 2), ...strategy(4, 2)],
  };
}

const rectangle = z.strictObject({
  id: z.enum(WALL_PANEL_IDS), x: z.int().nonnegative(), y: z.int().nonnegative(),
  w: z.int().min(3), h: z.int().min(2),
}).refine(p => p.x + p.w <= 12 && p.y + p.h <= 6);

function orderedAndSeparate(panels: WallRectangle[]) {
  return panels.every((p, i) => panels.slice(0, i).every(q =>
    q.id !== p.id && (q.y < p.y || (q.y === p.y && q.x < p.x)) &&
    (q.y + q.h <= p.y || q.x + q.w <= p.x || p.x + p.w <= q.x)));
}

const name = z.string().normalize().regex(/^[^\p{Cc}\p{Cf}]{1,40}$/u).refine(value => value === value.trim());
const temporary = z.string().regex(/^new:[a-zA-Z0-9_-]{1,64}$/);
const key = z.string().regex(/^[a-f0-9]{32}$/);
function collection(id: z.ZodType<string>) {
  const layout = z.strictObject({
    id, name, preset: z.enum(WALL_PRESETS),
    panels: z.array(rectangle).min(1).max(WALL_PANEL_IDS.length).refine(orderedAndSeparate),
  });
  return z.strictObject({
    version: z.literal(1), revision: key, active: id, layouts: z.array(layout).min(1).max(32),
  }).refine(({ active, layouts }) =>
    layouts.some(row => row.id === active) &&
    new Set(layouts.map(row => row.id)).size === layouts.length &&
    new Set(layouts.map(row => row.name.toUpperCase())).size === layouts.length);
}

export const savedCollection = collection(key);
export const layoutCommand = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("read"), displayId: wallId }),
  z.strictObject({
    op: z.literal("save"), displayId: wallId, requestId: z.uuid(), document: collection(z.union([key, temporary])),
  }),
]);

const layoutKey = () => crypto.randomUUID().replaceAll("-", "");

export function initialLayout(preset: "operational" | "strategic" = "operational"): WallLayoutDocument {
  const active = layoutKey();
  return {
    version: 1, revision: layoutKey(), active,
    layouts: [{ id: active, name: preset === "operational" ? "Operational" : "Strategic", preset, panels: layoutPresets()[preset] }],
  };
}

export function canonicalLayout(previous: WallLayoutDocument, candidate: WallLayoutDocument) {
  const ids = new Map(previous.layouts.map(({ id }) => [id, id]));
  for (const { id } of candidate.layouts) {
    if (temporary.safeParse(id).success) ids.set(id, layoutKey());
    else if (!ids.has(id)) return null;
  }
  return savedCollection.parse({
    ...candidate, revision: layoutKey(), active: ids.get(candidate.active),
    layouts: candidate.layouts.map(row => ({ ...row, id: ids.get(row.id) })),
  });
}

export function effectivePanels(document: WallLayoutDocument, allowed: ReadonlySet<WallPanelId>) {
  const panels = document.layouts.find(row => row.id === document.active)?.panels ?? [];
  if (WALL_PANEL_IDS.every(id => allowed.has(id))) return panels;
  const selected = panels.filter(row => allowed.has(row.id));
  return selected.map(({ id }, index) => {
    const band = Math.floor(index / 3);
    const h = 6 / Math.ceil(selected.length / 3);
    const w = 12 / Math.min(3, selected.length - band * 3);
    return panel(id, (index % 3) * w, band * h, w, h);
  });
}
