import { z } from "zod";
import { isRangerAttentionKey, ReleasedText } from "./live-work";
import { ownEntries, publishedTo, released, wallId, type audience } from "./wall-audience";

export const horizon = z.enum(["now", "today", "this-week", "next-30-days"]);
const project = z.object({ id: wallId, publishedTo });
const principalWait = z.object({
  publishedTo, principal: z.literal(true),
  attentionKey: z.string().refine(key => key.startsWith("ranger:")
    ? isRangerAttentionKey(key) : /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(key)),
});
const instant = z.iso.datetime().optional();
const item = z.object({
  id: wallId, kind: z.enum(["task", "meeting", "run"]), title: ReleasedText, publishedTo,
  projects: z.unknown().optional(), wait: z.unknown().optional(),
  start: instant, end: instant, due: instant,
  active: z.boolean().optional(), blocked: z.boolean().optional(), neglected: z.boolean().optional(),
}).refine(row => !row.end || (!!row.start && Date.parse(row.start) < Date.parse(row.end)));

export type WallWorkFact = Omit<z.infer<typeof item>, "projects" | "wait"> & {
  projects?: z.infer<typeof project>[];
  wait?: z.infer<typeof principalWait>;
};

export function wallWork(input: unknown, target: z.infer<typeof audience>, projects: Set<string>) {
  const entries = ownEntries(input);
  if (!entries) return null;
  const seen = new Set<string>();
  return entries.flatMap(entry => {
    const row = released(item, entry, target);
    if (!row) return [];
    const { publishedTo: _, projects: refs, wait, ...work } = row;
    const key = work.kind + "/" + work.id;
    if (seen.has(key)) return [];
    seen.add(key);
    const ids = (ownEntries(refs) ?? []).flatMap(ref => {
      const link = released(project, ref, target);
      return link && projects.has(link.id) ? [link.id] : [];
    });
    const decision = wait === undefined ? null : released(principalWait, wait, target);
    return [{ ...work, projects: [...new Set(ids)], ...(decision && { attentionKey: decision.attentionKey }) }];
  });
}

export type Work = NonNullable<ReturnType<typeof wallWork>>[number];

export function selectHorizon(now: number, timeZone: string, range: z.infer<typeof horizon>) {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "numeric", day: "numeric", calendar: "iso8601" });
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
  const day = (at: number) => {
    const parts = formatter.formatToParts(at);
    const field = (name: string) => Number(parts.find(part => part.type === name)?.value);
    return Date.UTC(field("year"), field("month") - 1, field("day"));
  };
  const today = day(now);
  const first = range === "this-week" ? today - ((new Date(today).getUTCDay() + 6) % 7) * 86400000 : today;
  const after = first + (range === "this-week" ? 7 : range === "next-30-days" ? 30 : 1) * 86400000;
  return (row: Work) => {
    if (row.active) return true;
    if (range !== "now" && row.due) {
      const due = day(Date.parse(row.due));
      if (due >= first && due < after) return true;
    }
    if (!row.start) return false;
    const start = Date.parse(row.start);
    const last = row.end ? Date.parse(row.end) - 1 : start;
    return range === "now" ? start <= now && now <= last : day(start) < after && day(last) >= first;
  };
}
