export const DAY_MS = 86_400_000;

export const deskTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

export function clock(at: number): string {
  return new Date(at).toTimeString().slice(0, 5);
}

export function startOfDay(now: number, offsetDays = 0): number {
  const d = new Date(now);
  if (offsetDays) d.setDate(d.getDate() + offsetDays);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export { localDay } from "../../../common/local-day";
