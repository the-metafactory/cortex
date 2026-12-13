import { scopedEventId } from "../../desk/sources/calendar-identity";

export const fixtureEventId = (id: string) => scopedEventId({ id, title: id, start: "2026-11-04T10:00:00Z" });
export const fixtureEventKey = (source: string, id: string) => `cal:${source}:${fixtureEventId(id)}`;
