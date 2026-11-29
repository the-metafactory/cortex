import type { DeskFoldedGroup, DeskItem, DeskItemKind } from "./types";

export function fold(rest: DeskItem[]): DeskFoldedGroup[] {
  const groups = new Map<DeskItemKind, DeskFoldedGroup>();
  for (const item of rest) {
    const g = groups.get(item.kind) ?? { kind: item.kind, count: 0, example: item.title };
    g.count += 1;
    groups.set(item.kind, g);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

interface RangerAttentionGroup {
  key: string;
  label: string;
  items: DeskItem[];
}

export function rangerAttention(items: DeskItem[], limit: number): { visible: DeskItem[]; groups: RangerAttentionGroup[] } {
  const visible: DeskItem[] = [];
  const groups = new Map<string, RangerAttentionGroup>();
  let count = 0;
  for (const item of items) {
    if (item.source !== "ranger" || (item.kind !== "decision" && item.kind !== "grilling") || count++ < limit) {
      visible.push(item);
      continue;
    }
    const key = item.rangerMap?.key ?? item.detail.refs[1] ?? item.source;
    const group = groups.get(key) ?? { key, label: item.rangerMap?.label ?? key, items: [] };
    group.items.push(item);
    groups.set(key, group);
  }
  return { visible, groups: [...groups.values()] };
}
