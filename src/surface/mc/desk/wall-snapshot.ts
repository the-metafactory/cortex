import { releasedPlanAttention } from "./portfolio-plan-store";
import type { DeskOptions } from "./compose";
import { portfolioFrom } from "./portfolio-reader";
import { publishedPortfolio } from "./portfolio-discovery-store";
import type { Database } from "bun:sqlite";
import type { WallAudience, WallSelection, WallSnapshot, WallCatalog } from "../../../desk-api";
import { WALL_PANEL_IDS } from "../../../desk-api/wire/wall-layout";
import type { WallRegistry } from "./wall-registry";
import { maxLeaseMs } from "./wall-audience";
import { layoutPresets } from "./wall-layout";
import { catalogFromSource } from "./wall-catalog";
import { readStrategicSource, readWallSoma, type WallSomaOptions } from "./wall-soma";
import { projectWallStrategy, wallSelection } from "./wall-strategy";
import { readWallOperational, type WallOperationalSources } from "./wall-operational";
import { expireWallPlacement } from "./wall-operational-placement";
import { deskTimeZone } from "./time";

export interface WallSources {
  principal?: string;
  catalog?: WallSomaOptions;
  portfolio?: DeskOptions;
  operational?: WallOperationalSources;
}

const personal = new Set(WALL_PANEL_IDS);
const shared = new Set(layoutPresets().strategic.map(row => row.id));
const allowed = (level: WallAudience) => level === "personal" ? personal : shared;

export function selectionOf(url: URL) {
  const query: Record<string, string> = {};
  for (const [key, value] of url.searchParams) {
    if (Object.hasOwn(query, key) || !Object.hasOwn(wallSelection.shape, key)) return null;
    query[key] = value;
  }
  return wallSelection.safeParse(query).data ?? null;
}

function catalogFor(db: Database, sources: WallSources, source: Awaited<ReturnType<typeof readWallSoma>> | null) {
  if (!source || !sources.principal || !sources.catalog) return null;
  try {
    const result = catalogFromSource(db, sources.principal, sources.catalog, source);
    return result.error ? null : result satisfies WallCatalog;
  } catch (error) {
    process.stderr.write(error instanceof Error ? "Wall strategy storage unavailable\n" : "Wall strategy rejected\n");
    return null;
  }
}

export class WallRead {
  private readonly controller = new AbortController();
  private readonly authority;
  readonly audience;
  readonly displayId;
  readonly observedAt;
  readonly expiresAt;
  readonly signal = this.controller.signal;

  constructor(private registry: WallRegistry, private credential?: string) {
    this.authority = credential ? registry.resolve(credential) : undefined;
    this.observedAt = this.authority?.lease.issuedAt ?? Date.now();
    this.audience = this.authority?.audience ?? "public";
    this.displayId = this.authority?.displayId;
    this.expiresAt = this.authority?.lease.expiresAt ?? this.observedAt + maxLeaseMs;
    if (credential && !this.authority) { this.stop(); return; }
    const unsubscribe = this.displayId ? registry.onBindingChange(this.displayId, this.stop) : undefined;
    const deadline = setTimeout(this.stop, this.expiresAt - Date.now());
    this.signal.addEventListener("abort", () => { clearTimeout(deadline); unsubscribe?.(); }, { once: true });
  }

  stop = () => { this.controller.abort(); };

  valid() {
    const now = Date.now();
    if (this.signal.aborted || now < this.observedAt || now >= this.expiresAt) return false;
    if (!this.credential) return true;
    const current = this.registry.resolve(this.credential);
    return !!current && current.displayId === this.displayId && current.audience === this.audience &&
      current.ceiling === this.authority?.ceiling;
  }

  async snapshot(db: Database, sources: WallSources, selection: WallSelection, portfolio = false) {
    if (this.signal.aborted) return null;
    const aborted = Promise.withResolvers<null>();
    const cancel = () => { aborted.resolve(null); };
    this.signal.addEventListener("abort", cancel, { once: true });
    try {
      return await Promise.race([this.compose(db, sources, selection, portfolio), aborted.promise]);
    } finally {
      this.signal.removeEventListener("abort", cancel);
    }
  }

  private async compose(db: Database, sources: WallSources, selection: WallSelection, portfolio: boolean): Promise<WallSnapshot | null> {
    if (!this.valid()) return null;
    const { observedAt, expiresAt, audience, signal } = this;
    const desk = portfolio && sources.principal && sources.portfolio?.projectEdits ? sources.portfolio : undefined;
    const [{ operational, work }, source, data] = await Promise.all([
      readWallOperational(audience, observedAt, signal, sources.operational),
      sources.principal && sources.catalog ? readWallSoma(sources.catalog) : null,
      desk ? readStrategicSource(desk) : undefined,
    ]);
    if (!this.valid()) return null;
    const catalog = catalogFor(db, sources, source);
    const authority = this.authority ?? { kind: "unregistered" };
    const strategy = catalog && projectWallStrategy({
      authority, catalog, work,
      now: observedAt, timeZone: deskTimeZone(), selection,
    });
    const panels = this.credential ? this.registry.layoutPanels(this.credential, allowed) : layoutPresets().strategic;
    if (!panels) return null;
    expireWallPlacement(operational.placement, Date.now());
    const snapshot: WallSnapshot = { version: 1, observedAt, expiresAt, audience, operational, strategy, panels };
    if (catalog && desk && sources.principal) {
      const { editor, projects } = portfolioFrom(data, catalog, true);
      if (editor) {
        const context = { desk, principal: sources.principal, projects };
        let attention: ReturnType<typeof releasedPlanAttention> | undefined;
        const visible = publishedPortfolio(db, context, authority, observedAt, (id, ids) => {
          attention ??= releasedPlanAttention(db, context, observedAt);
          return attention(id, ids);
        });
        if (visible) snapshot.portfolio = visible;
      }
    }
    return this.valid() ? snapshot : null;
  }
}
