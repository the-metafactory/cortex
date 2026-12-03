/**
 * MIG-7.2 base — CortexConfig schema (the flipped model from architecture §9.1).
 *
 * Replaces grove-v2's `AgentConfig` shape (`agent:` + `discord:[]` + `mattermost:[]` +
 * `trustedAgentBots:`) with a first-class agent model:
 *
 *   principal:                  who is running this cortex instance
 *   agents:                    first-class agent bundles
 *     - id: luna
 *       displayName: Luna
 *       persona: ./personas/luna.md
 *       roles: [operator]
 *       trust: [echo, holly, ivy]
 *       presence:              owned by the agent — one per platform
 *         discord: { token, guildId, ... }
 *         mattermost: { ... }
 *   renderers:                 multi-agent / non-agent-bound surfaces
 *     - kind: dashboard | pagerduty | cli-tail | webhook-out
 *   nats:                      bus runtime config (M2)
 *   github:                    GitHub webhook surface (taps)
 *   claude / paths / etc.      cross-cutting infra (unchanged shape)
 *
 * This file is **additive** — `AgentConfig` in `./config.ts` continues to be the
 * load-bearing config until MIG-7.2 sub-PRs (7.2a registry, 7.2b trust-resolver,
 * 7.2c adapter refactor, 7.2d renderers, 7.2e migrate-config) move call-sites
 * across. See `docs/plan-cortex-migration.md` §4 MIG-7.2*.
 *
 * Coupling rules from architecture §9.3 enforced by this schema:
 *   - agents never reference other agents' platform user IDs (trust is by agent id)
 *   - presence blocks carry only credentials, not assistant-prompt or role overrides
 *   - the assistant prompt is platform-neutral (just a markdown file path)
 *   - renderers never publish on the bus (kind enum constrains the choice set)
 */

import { z } from "zod/v4";

import { BRAIN_PROTOCOL_ID } from "../../brain/protocol";
// API-P1.3 (#2063) — the `inference` schema now lives in a dependency-free leaf
// (see the re-export block below for why). Imported here for the `inference`
// field on `CortexConfigSchema` AND re-exported so existing importers of these
// symbols from `../types/cortex-config` keep resolving unchanged.
import {
  ProviderCapabilitiesOverrideSchema,
  InferenceProviderSchema,
  InferenceProfileSchema,
  InferenceConfigSchema,
} from "../inference/inference-config-schema";
import type {
  ProviderCapabilitiesOverride,
  InferenceProvider,
  InferenceProfile,
  InferenceConfig,
} from "../inference/inference-config-schema";
import { AgentEnvSchema } from "../config/agent-env";
import { CapabilitySchema } from "./capability";
import { REVIEW_FLAVORS, reviewFlavorOfCapability } from "./review-flavors";
import {
  CockpitSchema,
  GroveSchema,
  McSchema,
  VigilSchema,
  LedgerSchema,
  NetworkClaudeSchema,
  NetworkCloudSchema,
  NetworkFileSchema,
  SecurityPostureSchema,
} from "./config";
import { SubstratesSchema } from "../substrates/config-home";
import { NKEY_PUBKEY_REGEX } from "./nkey";
import { NatsSubjectsSchema } from "./nats-subjects";
import { LETTER_PREFIX_ID_REGEX } from "./id";
import { OfferingSchema, superRefineOfferings } from "./offering";
import { AdmissionPolicySchema } from "./admission";
import { CAPABILITY_ID_REGEX } from "./capability";
import { checkPublicOfferingBackendGate } from "./public-offering-backend-gate";
import { StackConfigSchema, deriveStackId } from "./stack";

// =============================================================================
// JetStream stream sizing — single source of truth (cortex#1197)
// =============================================================================

/**
 * Default `max_bytes` RESERVATION for a cortex control-plane JetStream stream
 * (CODE_REVIEW, REVIEW_LIFECYCLE, DEV_IMPLEMENT, the release stream).
 *
 * These are interest-retention, max-age-bounded control streams that hold
 * KB-scale envelopes. A live deployment showed the previous 512 MiB default
 * was ~8000× the footprint AND — fatally — capped a stack at only TWO streams
 * under the common `max_file: 1gb` JetStream limit (2 × 512 MiB = the whole GB),
 * so the third stream a dev-loop stack needs (`DEV_IMPLEMENT`, plus the release
 * stream) failed to provision with "insufficient storage resources available",
 * silently disabling the `dev.implement` consumer (cortex#1197). 64 MiB still
 * absorbs ~100k typical envelopes and fits ~16 streams per GB.
 *
 * EVERY stream-provisioning site reads this constant so the reservation can
 * never drift between the schema defaults, the boot path, the provisioning
 * helper fallback, and the `stack create` scaffold.
 */
export const DEFAULT_STREAM_MAX_BYTES = 64 * 1024 * 1024;

// =============================================================================
// Helper — Zod v4 empty-default workaround
// =============================================================================

/**
 * Zod v4 quirk: `schema.default({} as any)` does NOT re-parse `{}` through the
 * inner schema. Consumers that omit the field get the literal `{}` rather than
 * the populated inner defaults — so `parsed.attachments.enabled` is undefined
 * instead of `true`.
 *
 * `emptyDefault(schema)` wraps a ZodObject so the default value is computed by
 * parsing `{}` through the schema itself, which DOES trigger field-level
 * defaults. Eager computation — the inner parse happens once at schema-
 * definition (module load) time, and the resulting value is reused for every
 * subsequent `.parse()` call on the outer schema. This keeps validation
 * predictable and avoids per-parse-call recomputation.
 *
 * Use this everywhere a "block is optional and falls back to its own field
 * defaults" pattern is needed. Single greppable site replaces the scattered
 * `as any` casts inherited from grove-v2's config.ts.
 */
function emptyDefault<T extends z.ZodObject<z.ZodRawShape>>(schema: T) {
  // Eagerly parse `{}` through the schema to compute the inner-default-applied
  // shape, then use that concrete value as the literal default. Zod's typed
  // default expects `NoUndefined<output<T>>` which the parse result satisfies
  // structurally — but the generic narrowing requires a single localized
  // `as never` cast at the call to `.default()`. This is the only type-system
  // escape hatch in the file; the rest is strongly-typed.
  return schema.default(schema.parse({}) as never);
}

// =============================================================================
// Principal — who is running this cortex instance
// =============================================================================

/**
 * The principal is the human (or team) running this cortex deployment. Replaces
 * grove-v2's `agent.operatorId` + `agent.operatorDiscordId` + `agent.operatorMattermostId`
 * fields by lifting them out of the (now removed) singular `agent:` block.
 *
 * R1 vocabulary migration (cortex#388) — `principal:` is the canonical
 * key in `cortex.yaml`. The transition-release legacy-block alias
 * was removed at v3.0.0 (manifest PR-11); principals upgrading from
 * cortex v2.x run `cortex migrate-config` to rewrite their cortex.yaml
 * before installing v3.
 */
export const PrincipalConfigSchema = z.object({
  /**
   * Principal identifier — used as the `{principal}` subject segment on the
   * bus (`local.{principal}.…`). Must be safe to embed verbatim in NATS
   * subjects.
   *
   * Grammar: lowercase alphanumeric + hyphen, **first character must be a
   * letter**. The letter-prefix rule mirrors `StackConfigSchema.id` segments
   * (cortex#141): NATS subject segments starting with a digit interact poorly
   * with downstream pattern-matchers that treat segments as numeric literals.
   * Letter-prefix is the safe boundary.
   *
   * Closing cortex#141 — the round-trip invariant `PrincipalConfigSchema.id →
   * deriveStackId → StackConfigSchema.id` now holds for every value the
   * upstream gate accepts. Migration hint for a principal hitting this rule:
   * rename `2andreas` → `team2andreas` or `andreas-2026` (prepend / wrap the
   * digits with a letter-prefixed token).
   */
  id: z.string().min(1).regex(
    LETTER_PREFIX_ID_REGEX,
    "principal id must be lowercase alphanumeric + hyphen, starting with a letter (e.g. 'andreas', 'team-research'); rename digit-prefixed ids like '2andreas' to 'team2andreas' or 'andreas-2026'",
  ),
  /** Display name shown on the dashboard. Defaults to `id`. */
  displayName: z.string().optional(),
  /** Principal's Discord user id — receives DM notifications from agents. */
  discordId: z.string().optional(),
  /** Principal's Mattermost user id — same purpose, Mattermost-side. */
  mattermostId: z.string().optional(),
  /** Principal's Slack user id (`U...`) — same purpose, Slack-side. */
  slackId: z.string().optional(),
  /**
   * cortex#2524 — principal's caller identity on the `web` surface
   * (`metafactory-cortex-adapter-web`). Must equal the `authorId` the
   * binding's `authScheme` derives for the principal (CF Access JWT `sub`,
   * or the `authHeader` value); the surface principal gate compares an
   * inbound reply's `authorId` against it verbatim. Mirror it into
   * `policy.principals[].platform_ids.web` like the other platform ids.
   */
  webId: z.string().optional(),
  /**
   * Data residency stamped into `sovereignty.data_residency` on emitted
   * envelopes. ISO-3166-1 alpha-2 country code (two uppercase ASCII letters).
   * Defaults to "NZ" when omitted. Principals in AU/EU/US/etc. set this to
   * match their jurisdiction.
   *
   * Format-enforced so a typo at config time fails fast rather than emitting
   * envelopes with malformed residency tags that survive into compliance
   * audits (Holly W2 review).
   */
  dataResidency: z.string()
    .regex(/^[A-Z]{2}$/, "dataResidency must be a 2-letter ISO-3166-1 alpha-2 country code")
    .default("NZ"),
});

export type PrincipalConfig = z.infer<typeof PrincipalConfigSchema>;

/**
 * The principal's platform user ids, one per surface. The one shape the
 * loader's `LoadedConfig.principal`, `StartCortexOptions.principal` and the
 * surface principal gate's `PrincipalIdentity` share, so a new surface's id
 * is added once, here on the schema.
 */
export type PrincipalPlatformIds = Pick<
  PrincipalConfig,
  "discordId" | "mattermostId" | "slackId" | "webId"
>;

// R1 vocabulary migration (cortex#388) v3.0.0 BREAKING — the
// `OperatorSchema` / `Operator` deprecated aliases were removed at
// v3.0.0 (manifest PR-11). External importers update to
// `PrincipalConfigSchema` / `PrincipalConfig`.

// =============================================================================
// Agent presence — one block per platform an agent shows up on
// =============================================================================

/**
 * Discord presence — an agent's identity on a Discord guild. The full grove-v2
 * `DiscordInstanceSchema` carries channel ids, role config, DM rules, etc.;
 * we keep them here in the same shape so adapter code can move with minimal
 * field renames. The architecture §9.3 coupling rules forbid overriding the
 * parent agent's assistant or roles in a presence block — those live on the
 * parent agent.
 */
export const DiscordPresenceSchema = z.object({
  /** Whether this presence is active. Default: true. */
  enabled: z.boolean().default(true),
  token: z.string().min(1),
  guildId: z.coerce.string().min(1),
  agentChannelId: z.coerce.string().min(1),
  logChannelId: z.coerce.string().min(1),
  /** Channel id for worklog threads (G-200). If set, agent tasks get threaded updates. */
  worklogChannelId: z.coerce.string().optional(),
  contextDepth: z.number().int().positive().default(10),
  /** Post agent events to #agent-log. Default: false (opt-in). */
  enableAgentLog: z.boolean().default(false),
  /**
   * v2.0.0 cutover (cortex#297) — `roles[]`, `defaultRole`, and `dm` retired.
   * Per-adapter authorisation now flows through the top-level `policy:` block
   * (`PolicyPrincipalSchema` / `PolicyRoleSchema`). Principals upgrading from
   * <v2.0.0 MUST run `bun src/cli/cortex/commands/migrate-config.ts` first.
   * See `docs/design-policy-cutover.md` §16.
   */
  /**
   * F-11: Optional Discord role id to mention on `severity = 'ping'`
   * notifications. Unset → plain channel post with no mention.
   */
  operatorRoleId: z.coerce.string().optional(),
  /**
   * cortex#98 (part A) — principal-set Discord user ids of peer bots that
   * are permitted to trigger this presence. MIRROR of
   * `DiscordInstanceSchema.trustedBotIds` in `./config.ts`; the cortex.yaml
   * loader (`loadCortexShape` in `src/common/config/loader.ts`) threads
   * this through to the synthesized legacy `DiscordInstance.trustedBotIds`
   * verbatim so the messageCreate bot-author gate in
   * `src/adapters/discord/index.ts` honours it.
   *
   * The TrustResolver (cortex#76) populates the effective allowlist
   * automatically for in-process peers (cortex#98 part B); this field
   * stays as the **cross-process bridge** — peers running in a different
   * cortex process that the in-process resolver can never see (e.g. Ivy
   * in PAI's local cortex trusting Holly in a server cortex). The two
   * sources merge in `src/cortex.ts` before the adapter starts.
   *
   * Empty array (default) is fine when every trusted peer is in-process.
   * `z.coerce.string()` matches the surrounding fields' shape — principals
   * who paste Discord snowflakes as numbers get them coerced rather than
   * a schema error. Each entry is a Discord snowflake; the bot's own
   * user id is never allowed regardless of this list (anti-self-loop
   * guard in `DiscordAdapter` is unchanged).
   */
  trustedBotIds: z.array(z.coerce.string()).default([]),
  /**
   * cortex#709 — DM stack-OWNERSHIP flag. The DM facet of the "one assistant,
   * many stacks" model (cortex#524): one Discord bot token is logged into N
   * cortex processes, each bound to a different `guildId`. The C-704 guild
   * filter gates GUILD traffic by `guildId`, but `message.guildId` is `null`
   * for DMs, so every process receives every DM and answers it — N duplicate
   * replies. There is no per-process dedup that can help (each process has its
   * own `recentMessageIds` Set), so the resolution must be config-driven, NOT
   * a first-to-respond race.
   *
   * `dmOwner` declares whether THIS stack owns the principal's DMs. Exactly
   * one stack in a multi-stack deployment should set it `true`; the rest set
   * `false` and drop DM-scoped `messageCreate` early (symmetric to the guild
   * gate). Guild routing is unaffected — this only gates the DM path.
   *
   * Default `true` (back-compat + safe single-stack default): a single-stack
   * deployment, and every config that predates this field, keeps answering
   * DMs exactly as before. A principal opts a SECONDARY stack out by setting
   * `dmOwner: false` on its presence.
   *
   * Misconfiguration semantics (documented so the failure mode is legible):
   *   - all stacks `true`  → degrades to today's double-answer bug (no worse
   *     than the pre-#709 status quo).
   *   - all stacks `false` → DMs go UNANSWERED. This is the deliberate
   *     fail-safe direction: "no action" is debuggable and reversible, whereas
   *     "duplicate action" (N agents independently acting on one DM) is not.
   */
  dmOwner: z.boolean().default(true),
  /**
   * MIG-3b / cortex#205: NATS subject patterns this Discord adapter renders
   * to chat. Threaded into `DiscordAdapterInfra.surfaceSubjects` at
   * construction time and registered with the surface-router as the
   * adapter's match set. Empty/undefined → the adapter never matches any
   * envelope and `DiscordAdapter` logs a one-shot warning at startup (the
   * v0 behaviour preserved for back-compat with operators on legacy
   * configs).
   *
   * Common values:
   *   - `local.{principal}.tasks.code-review.>` — pilot review-requests (IoAW
   *     Offer grammar per myelin/specs/namespace.md §Tasks Domain;
   *     renamed from Broadcast — vocabulary migration 2026-05, R11).
   *   - `local.{principal}.code.pr.review.>`    — sage review outcomes.
   *
   * Moves to per-renderer config at MIG-7.2d; for v1 the whole-adapter
   * subscription list is enough to unblock the bus→Discord render path.
   */
  surfaceSubjects: z.array(z.string().min(1)).default([]),
  /**
   * MIG-3b / cortex#207: Discord channel id where `renderEnvelope` posts
   * inbound bus envelopes that don't carry their own channel routing.
   * Threaded into `DiscordAdapterInfra.surfaceFallbackChannelId` at
   * construction.
   *
   * Unset (default) → the adapter receives matching envelopes (per
   * `surfaceSubjects`) but drops each one with a one-shot warning
   * (`discord-{instanceId}: has no surfaceFallbackChannelId configured
   * — dropping envelope ...`). This is the v0 behaviour preserved for
   * configs that subscribe-without-render (e.g. observability-only
   * deployments that log envelope receipts but don't post to chat).
   *
   * Principals typically set this to `agentChannelId` so review-requests
   * and similar bus events land in the agent's primary channel.
   * Future per-event-type routing (MIG-7.2d Renderer model) will
   * override on a per-envelope basis; this remains the fallback when
   * no per-event rule matches.
   */
  surfaceFallbackChannelId: z.coerce.string().optional(),
});

export type DiscordPresence = z.infer<typeof DiscordPresenceSchema>;

/**
 * Mattermost presence — an agent's identity on a Mattermost server. Mirrors
 * grove-v2's `MattermostInstanceSchema` minus the operator/role-override fields
 * that move to the parent agent.
 */
// TODO(cortex#205-followup): add `surfaceSubjects` mirror —
// `MattermostAdapter` already accepts it in its infra type
// (`src/adapters/mattermost/index.ts:57`), so today the bus→chat render
// path is principal-configurable via cortex.yaml for Discord but silently
// unreachable for Mattermost.
export const MattermostPresenceSchema = z.object({
  /** Whether this presence is active. Default: true. */
  enabled: z.boolean().default(true),
  callbackPort: z.number().int().default(8080),
  triggerWord: z.string().optional(),
  webhookUrl: z.string().optional(),
  apiUrl: z.string().optional(),
  apiToken: z.string().optional(),
  webhookToken: z.string().optional(),
  /** Channel ids to poll. If empty, uses search API (public channels only). */
  channels: z.array(z.string()).default([]),
  pollIntervalMs: z.number().int().positive().default(3000),
  /** Mattermost user ids allowed to trigger the bot. Empty = allow all. */
  allowedUsers: z.array(z.string()).default([]),
  /**
   * v2.0.0 cutover (cortex#297) — `roles[]` + `defaultRole` retired.
   * Authorisation flows through `policy.principals[]` / `policy.roles[]`.
   */
});

export type MattermostPresence = z.infer<typeof MattermostPresenceSchema>;

/**
 * Slack presence — an agent's identity in a Slack workspace. Mirrors the
 * Discord/Mattermost presence shape: tokens + workspace id + channels +
 * trusted user/bot ids + platform-side role allowlists.
 *
 * Transport choice: Socket Mode (`xapp-` app-level token paired with the
 * `xoxb-` bot token). Socket Mode keeps cortex behind NAT without needing a
 * public webhook URL — the same fit as Mattermost's outgoing-webhook
 * polling model and unlike Discord's gateway-with-public-bot path. HTTP /
 * Events API mode is deferred until a deployment actually needs it.
 *
 * Architecture §9.3 coupling rules: no overrides of the parent agent's
 * assistant or roles at this layer — those live on the parent agent.
 * `roles` here is the
 * platform-side allowlist that maps the agent's cortex-wide capability
 * set onto Slack user ids.
 */
export const SlackPresenceSchema = z.object({
  /** Whether this presence is active. Default: true. */
  enabled: z.boolean().default(true),
  /**
   * Bot user OAuth token (`xoxb-...`). Required. Used by the Web API
   * client for `chat.postMessage`, `conversations.replies`, etc.
   */
  botToken: z.string().regex(
    /^xoxb-/,
    "slack.botToken must be a bot user OAuth token (xoxb-...)",
  ),
  /**
   * App-level token (`xapp-...`) with `connections:write`. Required for
   * Socket Mode — the adapter opens a WebSocket connection to Slack using
   * this token. Distinct from `botToken`: `xoxb-` posts as the bot,
   * `xapp-` opens the events stream.
   */
  appToken: z.string().regex(
    /^xapp-/,
    "slack.appToken must be an app-level token (xapp-...)",
  ),
  /**
   * Slack workspace (team) id, `T...`. Stamped into the inbound message's
   * `guildId` field so network resolution and trust paths can disambiguate
   * across workspaces the same way they do across Discord guilds.
   */
  workspaceId: z.coerce.string().regex(
    // cortex#235 r1#6 — bound the regex. Real Slack team ids are
    // 9-11 chars (T + 8-10 base32-ish). 16 gives Slack headroom for
    // future expansion without admitting unbounded principal-pasted
    // garbage that would bloat downstream subject strings.
    /^T[A-Z0-9]{8,16}$/,
    "slack.workspaceId must be a Slack team id (T... with 8-16 trailing chars)",
  ),
  /**
   * Channels the adapter listens on / posts to. `id` is the canonical
   * `C...` channel id used by Slack APIs; `name` is the human-readable
   * label (no leading `#`) carried into `InboundMessage.channelName` for
   * routing.
   */
  channels: z.array(z.object({
    id: z.string().regex(
      // cortex#235 r1#6 — same upper-bound logic as workspaceId.
      // Real Slack channel/group ids are 11 chars; 16 leaves headroom.
      /^[CG][A-Z0-9]{8,16}$/,
      "slack channel id must be a Slack channel/group id (C... or G... with 8-16 trailing chars)",
    ),
    name: z.string().min(1),
  })).default([]),
  /**
   * Slack user ids (`U...`) allowed to trigger the bot. Empty = allow all
   * (subject to the platform-side `roles` allowlist below). Mirrors
   * `MattermostPresenceSchema.allowedUsers`.
   */
  allowedUserIds: z.array(z.string()).default([]),
  /**
   * Principal-set Slack **bot ids** (`B…`) of peer bots permitted to
   * trigger this presence. Mirrors `DiscordPresenceSchema.trustedBotIds`
   * — same cross-process bridge semantics.
   *
   * Echo cortex#233 round-2 N2: this field used to say "user ids (`U…`)"
   * but Slack delivers peer-bot messages as the `bot_message` subtype
   * with author identified by `event.bot_id` (`B…`), NOT `event.user`.
   * Principals populating `U…` values would silently never see their
   * trust take effect. Always use the `B…` value Slack reports for
   * the peer bot — visible in the peer bot's `auth.test.bot_id`, or
   * on the peer's app manifest under "Bot User".
   *
   * The bot's own ids (`auth.test.user_id` AND `auth.test.bot_id`)
   * are never allowed regardless of this list (anti-self-loop guard
   * in `SlackAdapter`).
   */
  trustedBotIds: z.array(z.coerce.string()).default([]),
  /**
   * v2.0.0 cutover (cortex#297) — `roles[]` + `defaultRole` retired.
   * Authorisation flows through `policy.principals[]` / `policy.roles[]`.
   */
  /**
   * MIG-3b mirror: NATS subject patterns this Slack adapter renders to
   * chat. Empty/undefined → adapter never matches in the surface-router.
   * See `DiscordPresenceSchema.surfaceSubjects` for the canonical
   * docstring and IoAW examples.
   */
  surfaceSubjects: z.array(z.string().min(1)).default([]),
  /**
   * MIG-3b mirror: Slack channel id where `renderEnvelope` posts
   * inbound bus envelopes that don't carry their own channel routing.
   * Unset → drop-with-warning per the Discord/Mattermost pattern.
   */
  surfaceFallbackChannelId: z.coerce.string().optional(),
});

export type SlackPresence = z.infer<typeof SlackPresenceSchema>;

/**
 * An agent's presence map — keyed by platform. Architecture §9.1 puts
 * presence under the parent agent, not the other way around. Adding a new
 * platform (Slack, etc.) adds a new optional key here at the time the
 * adapter lands — no speculative placeholders.
 *
 * **Empty presence (`presence: {}`) is valid** (cortex#245). A
 * headless agent has no human-facing surface — it runs CC sessions
 * via the dispatch-listener, emits envelopes onto the bus, and
 * surfaces on the dashboard. Useful for the multi-stack pattern
 * (cortex#244) where the second stack is bus-only until its
 * platform presence is wired in.
 */
export const PresenceSchema = z.object({
  discord: DiscordPresenceSchema.optional(),
  mattermost: MattermostPresenceSchema.optional(),
  slack: SlackPresenceSchema.optional(),
});

export type Presence = z.infer<typeof PresenceSchema>;

// =============================================================================
// Agent — first-class principal in the cortex deployment
// =============================================================================

/**
 * An agent bundles identity + assistant + capability set + platform credentials.
 * Architecture §9.1: agents are principals; platforms are servers; the agent's
 * credentials are how the agent shows up on a platform.
 *
 * Coupling rules from §9.3:
 *   - `trust` references other agents by their `id` (never by platform user id)
 *   - `persona` is a path to platform-neutral markdown
 *   - `roles` is the maximum capability set; presences may restrict, never widen
 */
/** Stays under the 20-minute JetStream ack_wait, so a killed brain is reported before the task is redelivered. */
export const MAX_BRAIN_TASK_TIMEOUT_MS = 19 * 60 * 1000;

/**
 * Bot Packs B-1 (`docs/design-bot-packs.md` §4) — the `brain:` block on an
 * agent's `runtime`. Declares WHO computes the function from inbound events to
 * effects (§2 "Brain" row): a first-party in-process engine (`kind: builtin`)
 * or an externally-authored subprocess speaking `cortex-brain/v1`
 * (`kind: exec`).
 *
 * **Absent ⇒ builtin ⇒ existing engine resolution untouched.** The whole block
 * is optional; an agent that omits `brain` keeps today's
 * `resolveReviewEngine(runtime)` behaviour byte-for-byte (the zero-migration
 * contract — every existing fixture config parses identically). `kind: exec`
 * is the new seam; the per-task exec path is B-1, the daemon lifecycle is B-2.
 *
 * The fields the schema carries (and what is LIVE vs. accepted-for-B-2):
 *   - `kind`       — `builtin` (default) | `exec`. LIVE.
 *   - `run`        — argv template (e.g. `"bun {pack}/brain/main.ts"`).
 *                    Required IFF `kind: exec` (a builtin has no command to
 *                    spawn). `{pack}` expands to the arc install dir at spawn.
 *   - `protocol`   — pinned to `cortex-brain/v1` (the only protocol B-1 speaks).
 *   - `lifecycle`  — `per-task` (default) | `daemon`. Both LIVE: `per-task`
 *                    (B-1) spawns per inbound task; `daemon` (B-2) supervises a
 *                    long-lived socket-multiplexed process.
 *   - `secrets`    — env var NAMES only (values resolve from the runtime env at
 *                    spawn). Install-time principal consent is the arc-side gate
 *                    (§8). Defaults to `[]`.
 *   - `dispatch_capabilities` — the manifest ALLOW-LIST for `dispatch` effects
 *                    (§8: "a brain may dispatch only what its manifest allows").
 *                    The BrainConsumer enforces it host-side. Defaults to `[]`
 *                    (a brain that dispatches nothing).
 *   - `maxRestarts` — daemon supervision restart cap. Accepted + documented;
 *                    unused until B-2 (per-task brains never restart).
 */
export const BrainConfigSchema = z
  .object({
    /**
     * `builtin` — the first-party in-process engine path (`engine: sage |
     * assistant`); cortex's process holds the code, a trust statement about
     * first-party code (§3). `exec` — the externally-authored subprocess seam
     * (process isolation IS the sovereignty story). Defaults to `builtin` so an
     * omitted/partial block preserves today's behaviour.
     */
    kind: z.enum(["builtin", "exec"]).default("builtin"),
    /**
     * The argv template cortex spawns for an `exec` brain, e.g.
     * `"bun {pack}/brain/main.ts"`. `{pack}` expands to the arc install dir.
     * Required IFF `kind: exec` (enforced by the superRefine below); ignored
     * for `builtin`.
     */
    run: z.string().min(1).optional(),
    packDir: z.string().min(1).optional(),
    /**
     * The wire protocol the brain speaks. Pinned to `cortex-brain/v1` — the
     * only protocol B-1 implements. A `z.literal` so a typo (or a future
     * `/v2` config used against a B-1 cortex) fails at load rather than at
     * the first spawn.
     */
    protocol: z.literal(BRAIN_PROTOCOL_ID).default(BRAIN_PROTOCOL_ID),
    /**
     * `per-task` — spawn the brain per inbound task, alive until it emits
     * `result` (B-1, LIVE). `daemon` — supervise a long-lived process on a
     * Unix-socket transport, multiplexing tasks by `task_id`, with crash
     * supervision (`maxRestarts`) and hot-swap drain (B-2, LIVE —
     * `src/brain/daemon-brain-host.ts`). Both are accepted at load. Defaults to
     * `per-task`.
     */
    lifecycle: z.enum(["per-task", "daemon"]).default("per-task"),
    /**
     * Names of secret env vars to inject into the brain process (§8, §12.2:
     * env injection with install-time consent). NAMES only — the values resolve
     * from the runtime env at spawn; cortex never stores secret material in the
     * manifest. The principal approves these at arc-install time (the same
     * consent shape as arc hook installation). Defaults to `[]`.
     */
    secrets: z.array(z.string().min(1)).default([]),
    /**
     * The manifest ALLOW-LIST for `dispatch` effects (§8). A brain emitting a
     * `dispatch` for a capability NOT in this list is refused host-side with
     * `effect_rejected` (`wont_do`) — fail-closed, the same posture as pulse's
     * enforcement gate. Defaults to `[]` (a brain that may dispatch nothing).
     * Distinct from `runtime.capabilities` (what the agent OFFERS the fleet);
     * this is what the brain may REQUEST of the fleet.
     */
    dispatch_capabilities: z.array(z.string().min(1)).default([]),
    timeout_ms: z.number().int().positive().max(MAX_BRAIN_TASK_TIMEOUT_MS).optional(),
    /**
     * Daemon supervision restart cap (§7.4): cortex restarts a crashed daemon
     * brain up to this many times, then marks the agent degraded (the restart
     * counter resets after a healthy uptime window). LIVE for `lifecycle: daemon`
     * as of B-2 (`DaemonBrainHost`); a `per-task` brain is spawned fresh per task
     * and never restarted, so the field is inert there. Non-negative integer;
     * defaults to 3.
     */
    maxRestarts: z
      .number()
      .int("agent.runtime.brain.maxRestarts must be an integer")
      .nonnegative("agent.runtime.brain.maxRestarts must be >= 0")
      .default(3),
    /**
     * cortex#2257 — OPT-IN for the `compose` effect: host-mediated substrate
     * voice (one tool-less model turn with the agent's own persona as system
     * prompt, answered as a `composed` event). DECLARED, not ambient — absent
     * (the default) ⇒ every `compose` the brain emits is refused
     * `effect_rejected` (`cant_do`). `lifecycle: daemon` only (the per-task
     * runner refuses it regardless). The model follows the agent's
     * `runtime.modelClass` ceiling downgrade-only and defaults to the cheap
     * end (`src/runner/brain-compose.ts`); a `local-only` agent never gets
     * the seam wired even with this flag set. Defaults to `false`.
     */
    compose: z.boolean().default(false),
  })
  .superRefine((brain, ctx) => {
    // `daemon` lifecycle is LIVE as of B-2 (socket transport + supervision +
    // hot-swap drain — `src/brain/daemon-brain-host.ts`). The B-1 load-time
    // rejection is removed; a `daemon` brain is now spawned once and supervised
    // (the BrainConsumer routes its tasks through the DaemonBrainHost). The
    // `exec`-with-`run` requirement below still applies to both lifecycles.

    // An `exec` brain has no behaviour without a command to spawn. Require
    // `run` so a half-declared exec brain fails at load, not at the first task.
    if (brain.kind === "exec" && (brain.run === undefined || brain.run.length === 0)) {
      ctx.addIssue({
        code: "custom",
        message:
          "agent.runtime.brain.run is required when brain.kind is 'exec' " +
          "(the argv cortex spawns, e.g. 'bun {pack}/brain/main.ts')",
        path: ["run"],
      });
    }
  });

export type BrainConfig = z.infer<typeof BrainConfigSchema>;

/**
 * Optional `runtime` block on an agent — declares the substrate harness and
 * dispatch mode for arc-installable sub-bots (cortex#60 D4 + design-arc-agent-
 * bots.md §5). Optional in v1: inline agents in cortex.yaml may omit it
 * (cortex assumes claude-code/in-process as the default substrate). Fragments
 * dropped under `agents.d/` SHOULD declare it for dashboard provenance.
 */
export const AgentRuntimeSchema = z.object({
  /**
   * cortex#917 — review ENGINE: which reviewer cortex's ReviewConsumer runs.
   *   - `sage`    — the standalone sage lens-CLI (deterministic pipeline:
   *                 fixed lens registry + pure `decideVerdict`). Run via the
   *                 sage runner; the LLM it runs lenses through is `model`.
   *   - `assistant` — a Claude-Code session that reads the CodeReview SKILL.md
   *                 + the agent persona and reviews in-session (Echo/Luna/Holly).
   *
   * Distinct from `substrate` (the M6 execution harness) and `model` (sage's
   * lens LLM). **Optional** for back-compat: when unset, `resolveReviewEngine`
   * derives it from the legacy `substrate` value (`pi-dev` → sage; everything
   * else → assistant), preserving pre-split routing (the engine value was
   * renamed `persona`→`assistant` in cortex#921 — routing-equivalent). New
   * configs SHOULD set it explicitly.
   */
  engine: z.enum(["sage", "assistant"]).optional(),
  /**
   * cortex#917 — the LLM `engine: sage` runs its lenses through, forwarded to
   * `sage review --substrate <model>`. Closed enum so an unsupported value is
   * rejected at config load (not silently coerced at dispatch). Only meaningful
   * for `engine: sage`. When omitted the sage runner falls back to its own
   * default (`SAGE_SUBSTRATE` env, else `pi`). NOT named `substrate` (reserved
   * for the M6 harness) nor `backend` (an avoided alias) — see CONTEXT.md.
   */
  model: z.enum(["claude", "codex", "pi"]).optional(),
  /** Execution substrate — the M6 harness (cortex#113 `HarnessId`). For
   *  `engine: assistant` this is the in-session harness (`claude-code`). Optional:
   *  `engine: sage` agents run through the sage CLI (no HarnessId) and omit it;
   *  the legacy `pi-dev` value is the back-compat shim that `resolveReviewEngine`
   *  maps to `engine: sage`. */
  substrate: z.enum(["claude-code", "codex", "pi-dev", "cursor", "custom", "api-agent"]).optional(),
  /**
   * API-P1.3 (epic #2055, Phase 1) — the named inference profile this agent
   * dispatches against when `substrate: api-agent`. Names a key in the
   * machine-layer `inference.profiles` map; the `ApiAgentHarness` resolves it
   * through the {@link InferenceRegistry} at dispatch time (fail closed when the
   * name is unknown / its provider is missing). Ignored by every other
   * substrate. Optional: an `api-agent` agent with no profile fails closed at
   * dispatch (a clear terminal), never silently falling back to a default model.
   */
  inferenceProfile: z.string().min(1).optional(),
  /** Dispatch mode. `in-process` = cortex's runner spawns the substrate;
   *  `standalone` = arc-installed daemon connects to the bus directly. */
  mode: z.enum(["in-process", "standalone"]),
  /** NATS capability names the agent claims (e.g. `code-review`,
   *  `research`). Cortex's dispatcher routes tasks via these.
   *  Empty list is allowed for `in-process` agents whose capabilities are
   *  declared elsewhere (e.g. inferred from `roles`); for `standalone`
   *  agents, at least one capability is required — see refine below. */
  capabilities: z.array(z.string().min(1)).default([]),
  /**
   * cortex#237 PR-4 — per-agent sovereignty mode declaration. One of the
   * four modes from `docs/architecture.md` §7.4:
   *
   *   - `open`      — auto-ack all matching tasks (no per-envelope evaluation).
   *   - `selective` — agent evaluates each envelope's sovereignty axes
   *                   (`classification`, `data_residency`, `model_class`) and
   *                   may nak with `wont_do` per design §7.2.
   *   - `strict`    — explicit capability + sovereignty match required;
   *                   any mismatch on any axis naks.
   *   - `bidding`   — triggers a request/reply (M6 pattern) for selection
   *                   optimisation. Reserved for future bidding rollout.
   *
   * **Optional.** When unset the runtime consumer (PR-6) applies a
   * deployment-wide default — schema does not pick a default here so an
   * absent value remains observable downstream. Existing cortex.yaml
   * configs that pre-date this field continue to parse unchanged.
   *
   * Enum lifted verbatim from myelin's `sovereignty_required` (vendor
   * `envelope.schema.json:159` — F-021 + F-10 bidding) so the agent-side
   * declaration and the envelope-side requirement share one taxonomy.
   * Runtime consumption is PR-5/PR-6's concern; this PR is schema-only.
   */
  sovereignty: z.enum(["open", "selective", "strict", "bidding"]).optional(),
  /**
   * cortex#237 PR-4 — upper bound on the number of concurrent dispatched
   * tasks this agent will admit. When the in-flight count reaches this
   * value the consumer (PR-6) emits `dispatch.task.failed` with
   * `reason.kind = "not_now"` and naks the JetStream message per design
   * §7.3 (backpressure). The retry_after_ms hint is consumer-side
   * derived — this schema only carries the bound itself.
   *
   * **Optional.** Treated as "unbounded" by downstream consumers when
   * absent. A value of `0` is rejected (zero would mean "never accept
   * any work", which is more clearly expressed by omitting the agent
   * from the capability catalog entirely). Non-integer and negative
   * values are rejected at parse time so a typo (`maxConcurrent: 1.5`,
   * `maxConcurrent: -1`) surfaces immediately at config load rather
   * than as a runtime error on first dispatch.
   *
   * Runtime consumption is PR-5/PR-6's concern; this PR is schema-only.
   */
  maxConcurrent: z
    .number()
    .int("agent.runtime.maxConcurrent must be an integer (got a fractional number)")
    .positive("agent.runtime.maxConcurrent must be a positive integer (omit the field for unbounded concurrency)")
    .optional(),
  /**
   * cortex#906 (governance Stage 1b) — the kind of model this agent actually
   * runs, used by the consumer-side sovereignty gate to refuse a task whose
   * envelope demands a local model (`model_class: local-only` or
   * `frontier_ok: false`) when this agent is frontier-capable.
   *
   *   - `local-only` — runs a local model exclusively (Ollama, on-box); may
   *                    execute any task (it cannot leak to a frontier model).
   *   - `frontier`   — runs a frontier (cloud) model; refused local-only tasks.
   *   - `any`        — may run either; treated as frontier-capable by the gate.
   *
   * **Optional.** When unset the sovereignty gate fails closed for tasks that
   * demand a local model (an agent that cannot prove its class cannot prove
   * compliance); tasks that permit any model are unaffected. Mirrors the
   * `model_class` axis of the myelin envelope so the agent-side declaration
   * and the envelope-side requirement share one taxonomy.
   *
   * NOTE: a self-declared class is honest-but-spoofable. The hard-deny posture
   * ties trust in this value to the signing identity (cortex#327 audit→enforce);
   * until that lands the gate runs in audit-parity (logs the verdict, does not
   * drop).
   */
  modelClass: z.enum(["local-only", "frontier", "any"]).optional(),
  /**
   * Bot Packs B-1 (`docs/design-bot-packs.md` §4) — the brain block. Declares
   * whether this agent's behaviour is a first-party in-process engine
   * (`kind: builtin`, the default) or an externally-authored `cortex-brain/v1`
   * subprocess (`kind: exec`). ABSENT ⇒ builtin ⇒ `resolveReviewEngine`
   * untouched (zero-migration). See {@link BrainConfigSchema}.
   */
  brain: BrainConfigSchema.optional(),
}).refine(
  // Echo M2 on cortex#62 — a `standalone` agent with zero capabilities parses
  // fine but routes zero work. The daemon connects to NATS, publishes nothing
  // to the capability KV, and just sits there. Worst-of-both failure mode:
  // principal sees the agent in the dashboard, dispatcher never gives it
  // anything to do. Catch it at config-load time.
  (rt) => rt.mode !== "standalone" || rt.capabilities.length >= 1,
  {
    message:
      "agent.runtime.capabilities must list at least one capability when " +
      "runtime.mode is 'standalone' (otherwise the daemon registers no NATS " +
      "subjects and silently fails to receive tasks)",
    path: ["capabilities"],
  },
).superRefine((rt, ctx) => {
  // Sage cortex#1033 (blocker) — an exec brain's capability ids become EXACT
  // NATS subject segments in the BrainConsumer pull filter. Free text here
  // would let a fragment declare `>` or `soc.>` and claim tasks far beyond
  // its capability. Enforce the capability-id grammar at LOAD time for both
  // the subscription list and the dispatch allow-list. Builtin agents keep
  // the legacy looseness (their subjects are built by the review path's own
  // fixed taxonomy, not raw manifest text).
  const brain = rt.brain;
  if (brain?.timeout_ms !== undefined && (brain.kind !== "exec" || brain.lifecycle === "daemon")) {
    ctx.addIssue({
      code: "custom",
      message: "agent.runtime.brain.timeout_ms applies only to a per-task exec brain",
      path: ["brain", "timeout_ms"],
    });
  }
  if (brain?.kind !== "exec") return;
  rt.capabilities.forEach((cap, i) => {
    if (!CAPABILITY_ID_REGEX.test(cap)) {
      ctx.addIssue({
        code: "custom",
        message:
          `agent.runtime.capabilities[${i}] ("${cap}") is not a valid capability id — ` +
          "exec-brain capabilities become exact NATS subject segments and must match " +
          "the capability grammar (dot-separated lowercase segments; no wildcards)",
        path: ["capabilities", i],
      });
    }
  });
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Zod superRefine still sees hand-written configs while defaults are being applied.
  (brain.dispatch_capabilities ?? []).forEach((cap, i) => {
    if (!CAPABILITY_ID_REGEX.test(cap)) {
      ctx.addIssue({
        code: "custom",
        message:
          `agent.runtime.brain.dispatch_capabilities[${i}] ("${cap}") is not a valid ` +
          "capability id (no wildcards)",
        path: ["brain", "dispatch_capabilities", i],
      });
    }
  });
});

export type AgentRuntime = z.infer<typeof AgentRuntimeSchema>;

export const AgentSchema = z.object({
  /**
   * Logical agent id — stable across deployments.
   *
   * Grammar: lowercase alphanumeric + hyphen, **first character must be a
   * letter**. Mirrors `PrincipalConfigSchema.id` and `StackConfigSchema.id` segments
   * (cortex#141, cortex#144): the same trilogy of identifiers that end up
   * embedded verbatim in NATS subjects (`local.{principal}.{stack}.dispatch.{agent}.>`
   * after A.5.5). NATS subject segments starting with a digit interact poorly
   * with downstream pattern-matchers that treat segments as numeric literals;
   * letter-prefix is the safe boundary.
   *
   * Closing cortex#145 — the last permissive regex in the principal/stack/agent
   * trilogy now tightens to the same letter-prefix rule. Migration hint for an
   * agent id hitting this rule: rename `2agent` → `team-2agent` or
   * `agent-2026` (prepend / wrap the digits with a letter-prefixed token).
   */
  id: z.string().regex(
    LETTER_PREFIX_ID_REGEX,
    "agent id must be lowercase alphanumeric + hyphen, starting with a letter (e.g. 'luna', 'echo', 'team-research'); rename digit-prefixed ids like '2agent' to 'team-2agent' or 'agent-2026'",
  ),
  /** Display name shown to humans. */
  displayName: z.string().min(1),
  /**
   * Path to the agent's persona markdown file. Resolved relative to the
   * cortex config file. Architecture §9.3: personas are platform-neutral
   * — no `<@id>` mentions baked in; the adapter translates at render time.
   */
  persona: z.string().min(1),
  /**
   * v2.0.0 cutover (cortex#297) — `AgentSchema.roles[]` retired.
   * Authorisation flows through `policy.principals[<agent_id>].role[]` →
   * `policy.roles[].capabilities[]`. The agent block no longer carries
   * an authorisation surface; capability declarations live in the
   * top-level `policy:` block.
   */
  /**
   * Peer agents this agent trusts (by logical agent id). When an inbound
   * message arrives from a trusted agent's platform user, the receiving
   * adapter treats it as agent-originated (vs human-originated).
   *
   * Coupling rule (§9.3): values MUST be agent ids — never platform user ids.
   * Schema-level format check applies the same `^[a-z][a-z0-9-]*$` regex as
   * `AgentSchema.id` and `PrincipalConfigSchema.id` (cortex#141/#144/#145 trilogy) so
   * a typo (e.g. accidentally pasting a Discord user id like `"1497..."`) is
   * caught at config load, not silently when the registry fails to resolve
   * the reference (Holly W2 review). The letter-prefix rule also catches the
   * digit-only-snowflake paste-bug deterministically rather than relying on
   * downstream registry resolution to fail.
   *
   * Validation that the referenced ids resolve to known agents happens at
   * load time in the agent registry (MIG-7.2a), not in this schema.
   */
  trust: z.array(
    z.string().regex(
      LETTER_PREFIX_ID_REGEX,
      "trust entries must be agent ids — lowercase alphanumeric + hyphen, starting with a letter (e.g. 'echo', 'team-research'); rename digit-prefixed entries like '2agent' to 'team-2agent' or 'agent-2026'",
    ),
  ).default([]),
  /**
   * IAW Phase B.1 (cortex#114) — NKey public key the agent uses (via its
   * home stack) to sign outbound bot↔bot envelopes. Optional in Phase B.1:
   * agents without `nkey_pub` cannot participate in NKey-verified bot↔bot
   * dispatch and fall back to the platform-id trust path on Discord /
   * Mattermost DMs. The field becomes required for any agent intended to
   * speak on the bus once Phase C absorbs principals into the top-level
   * `policy:` block.
   *
   * Same regex as `StackConfigSchema.nkey_pub` (56-char U-prefixed base32):
   * NKeys are stack-scoped on the wire (the stack signs every envelope),
   * but at the cortex.yaml surface they're declared per-agent because
   * each agent has exactly one home stack today. When Phase D introduces
   * multi-stack-per-principal membership, the principal model migrates
   * this off `AgentSchema` onto `policy.principals[]`.
   */
  nkey_pub: z.string().regex(
    NKEY_PUBKEY_REGEX,
    "agent.nkey_pub must be a base32 NKey public key (U-prefixed, 56 chars total)",
  ).optional(),
  /**
   * Per-platform presence blocks. Empty object (`presence: {}`) is
   * valid — it declares a headless agent (cortex#245). The field
   * itself is still required, so a missing or mistyped `presence:`
   * key is rejected by Zod's required-field check.
   */
  presence: PresenceSchema,
  /**
   * F-2 (cortex#60 §5) — substrate harness + dispatch mode. Optional in v1:
   * inline cortex.yaml agents may omit it (cortex assumes
   * claude-code/in-process). Fragments dropped under `agents.d/` SHOULD
   * declare it so the dashboard renders accurate substrate provenance.
   */
  runtime: AgentRuntimeSchema.optional(),
  /**
   * cortex#1165 — the Pier "open-onboarding" gate. When `true`, this agent
   * will ACCEPT dispatch from senders who are NOT mapped to ANY principal in
   * `policy.principals[].platform_ids` — instead of denying, the inbound is
   * attributed to a synthetic, **zero-authority anonymous principal** (no
   * roles, no privileged short-circuit capability, no skills, no dir grants,
   * every tool restricted, not trusted for the prompt-injection filter) whose
   * ONLY purpose is to let the agent's chat session run so a concierge can
   * greet a stranger.
   *
   * **AUTH-GATE FLAG — default `false`/absent.** ONLY for issues-nothing
   * concierge agents (e.g. Pier) whose persona mints no credentials and whose
   * worst-case authority is "talk back in a public channel". Unflagged agents
   * (Luna, dev-loop, every real assistant) keep the strict deny: an unmapped
   * sender is denied with a pointer at `policy.principals[].platform_ids`.
   * The flag opens NO privileged path — the anonymous principal never enters
   * the policy engine/registry, so no role/capability check can ever resolve
   * it (see `anonOnboardingAccess` in `src/common/policy/resolve-access.ts`).
   *
   * Scope (cortex#1167 review): the gate only fires for a NON-DM message
   * arriving on the agent's bound public channel (the adapter already filters
   * inbound to that channel + guild). An unmapped DM stays denied — a stranger
   * cannot reach the concierge privately.
   */
  openOnboarding: z.boolean().optional(),
  /**
   * cortex#1167 (review MAJOR) — the EXPLICIT tool ALLOWLIST enforced on an
   * anonymous open-onboarding session. Tool confinement at the CC layer is an
   * allowlist when `allowedTools` is non-empty, but a DENY-LIST (allow-by-
   * default, including every `mcp__*`) when it is empty. A zero-authority
   * stranger must NOT get allow-by-default, so the anon session passes THIS
   * list as its `allowedTools`; anything not listed — every MCP tool, every
   * future tool — is denied.
   *
   * MUST mirror the agent's persona `allowedTools` (Pier → `[Read]`). Optional;
   * when `openOnboarding` is true and this is absent, the gate falls back to
   * the most-restrictive safe default `["Read"]` (read-only). Ignored when
   * `openOnboarding` is not set.
   */
  openOnboardingAllowedTools: z.array(z.string().min(1)).optional(),
  /**
   * WEB-2 / B1 — per-agent structural tool confinement. When set, these tool
   * names are added to `effectiveDisallowed` for EVERY CC session this agent
   * runs, regardless of the sender's policy tool grants.
   *
   * Unlike the policy-based confinement path (which inverts `tool.*` capability
   * grants from `CLAUDE_TOOL_INVENTORY`), this explicit list is authoritative at
   * the agent-declaration layer — no policy grant can widen it. Intended for
   * zero-tool facilitator agents (e.g. pylon) whose inbound messages
   * carry untrusted content and MUST NOT drive host execution.
   *
   * Mirrors grill.ts's explicit `--disallowedTools` DENY list on the brain-call
   * path. Optional: when absent, no per-agent tools are added to the deny set.
   */
  agentDisallowedTools: z.array(z.string().min(1)).optional(),
  /**
   * WEB-2 / B1 — when `true`, adds `--strict-mcp-config` to the CC session args
   * for this agent. Prevents the agent from inheriting MCP tools from the
   * principal's `~/.claude/settings.json` or project-level `CLAUDE.md`.
   *
   * Required for a complete zero-tool airgap: without it MCP tools (`mcp__*`)
   * remain accessible even when all 14 known CC tools appear in
   * `agentDisallowedTools`. Mirrors grill.ts's `--strict-mcp-config` flag.
   * Default `false`/absent.
   *
   * NOTE this is AGENT-level (all-or-nothing for every sender). Since
   * cortex#2111 the PRINCIPAL-level control is the `tool.mcp*` capability
   * namespace on policy roles: `mcp__*` is deny-by-default per principal
   * with explicit grants (`tool.mcp` | `tool.mcp.<server>` |
   * `tool.mcp.<server>.<tool>`), enforced by the MCP Guard PreToolUse hook
   * plus a `--strict-mcp-config` backstop for zero-grant principals. This
   * flag remains for structural airgaps that must hold regardless of who
   * asks (e.g. zero-tool facilitator agents).
   */
  strictMcpConfig: z.boolean().optional(),
  /**
   * cortex#1720 S1 — OPT-IN per-instance durable state.
   *
   * Names the blueprint (state bundle) that owns this agent's instance state,
   * per the agent-platform contract (`forge/design/agent-platform.md`
   * §"the `state` field"): `state: { blueprint: AgentState, version: ">=0.1.0" }`.
   *
   * **Stateless is the default — "bring your own grounding".** A fragment
   * WITHOUT `state` behaves exactly as before: no instance dir is scaffolded,
   * no lifecycle hook fires, zero new code paths. Every downstream step (the
   * scaffold-on-activation in `agent-state-scaffold.ts`, and S2–S4's replay /
   * dispatch / dashboard wiring) is guarded behind `if (agent.state)`.
   *
   * When present, on activation (boot + agents.d hot-reload) cortex ensures the
   * per-instance dir `~/.config/cortex/agents/{id}/` exists by SUBPROCESSING to
   * the state bundle's `ScaffoldFolders` workflow (no code imports from the
   * bundle — subprocess contract only). Scaffolding is idempotent and non-fatal:
   * a failure logs and never blocks activation or crashes the daemon.
   *
   * Additive: existing fragments omit this key and are unaffected.
   */
  state: z
    .object({
      /**
       * The state bundle that owns this instance's durable state. Free-form
       * string (the bundle name, e.g. `AgentState`); cortex does not enumerate
       * or validate bundle names — the platform's no-coupling rule keeps cortex
       * ignorant of the bundle's identity beyond "there is one".
       */
      blueprint: z.string().min(1),
      /**
       * Semver range the agent requires of the state bundle (e.g. `">=0.1.0"`).
       * Recorded for provenance; cortex does not resolve or enforce the range
       * in S1 (that is the installer/registry's job).
       */
      version: z.string().min(1),
    })
    .optional(),
  /**
   * cortex#2133 (epic #2164) — OPT-IN declarative per-agent environment
   * passthrough. A map of `NAME → literal-or-`env:NAME`-reference` that is
   * layered onto THIS agent's CC sessions at the SESSION layer (after
   * `scopeSessionEnv`, alongside cortex's own `CORTEX_*` pipeline vars — see
   * `resolveAgentEnv` in `src/runner/session-settings.ts`).
   *
   * Purpose: give a deployment credential a CLI-based skill needs (e.g.
   * `GOOGLE_APPLICATION_CREDENTIALS` for the `gws` skill) a declarative home in
   * cortex config, instead of a hand-edited launchd plist that `arc upgrade`
   * overwrites. Narrowest scope by design (same asymmetric-agent argument as
   * cortex#2111): only the agent that declares it gets the var, not every agent
   * on the stack.
   *
   * Values: a non-secret LITERAL (a path like `/…/sa.json` is a path, not a
   * secret) OR an `env:NAME` SECRET REFERENCE resolved from the daemon env at
   * call time and never stored in config (design §"Secrets and egress", D6).
   *
   * **HARD CONSTRAINT — an ALLOWLIST: deny-by-default (cortex#2133/#2164).**
   * Only the exact, case-sensitive names in `ALLOWED_AGENT_ENV_KEYS` (seeded
   * with just `GOOGLE_APPLICATION_CREDENTIALS`) may be set; every other key is
   * REJECTED at parse time ({@link AgentEnvSchema}) and re-dropped at runtime
   * (`resolveAgentEnv`). This inverts a former reserved-prefix DENYLIST that an
   * adversarial review proved un-completable — the session-hijack set (BASH_ENV,
   * PATH, NODE_OPTIONS, LD_PRELOAD, DYLD_INSERT_LIBRARIES, GIT_SSH_COMMAND,
   * *_PROXY, NODE_EXTRA_CA_CERTS, CLAUDE_/ANTHROPIC_/CORTEX_/GROVE_ prefixes, …) is
   * open-ended. Adding a permitted var is a reviewed cortex PR editing
   * `ALLOWED_AGENT_ENV_KEYS`. The `env:NAME` REF SOURCE name uses a DIFFERENT
   * shape — a prefix deny on CLAUDE_/ANTHROPIC_/CORTEX_/GROVE_ — because a source
   * is a READ, so a benign key cannot re-surface a guarded daemon var's value
   * (cortex#2133). Relocating a substrate config home is the `substrates:`
   * `configHome` seam's job (cortex#2132), not this map's.
   *
   * Additive: existing agents omit this key and are unaffected (byte-identical
   * to the pre-#2133 session env).
   */
  env: AgentEnvSchema.optional(),
  /**
   * cortex#2406 (vision#11) — OPT-IN GitHub App identity for this agent.
   * `identityName` names an entry in `~/.config/metafactory/github-apps/apps.yaml`
   * (see `src/common/auth/github-app-token.ts`). When set, cortex mints a
   * FRESH installation access token PER DISPATCH (never a boot-time snapshot
   * — installation tokens expire in ~1hr, the daemon can run for days) and
   * injects it as `GH_TOKEN` via the SAME `env:` passthrough mechanism above
   * (`GH_TOKEN` is one of the names in `ALLOWED_AGENT_ENV_KEYS`), so this
   * agent's `gh`/`git` calls act as its own bot identity (e.g. `atlas[bot]`)
   * instead of the principal's own account.
   *
   * Fail-closed: if minting fails, the dispatch is REFUSED rather than
   * starting the session without `GH_TOKEN` — silently proceeding could let
   * `gh`/`git` fall back to whatever ambient credential the host has (the
   * principal's own `gh auth`), which is the exact identity leak this field
   * exists to close. See `dispatch-handler.ts` / `dispatch-listener.ts`.
   *
   * Additive: existing agents omit this key and are unaffected.
   */
  github: z
    .object({
      identityName: z.string().min(1),
    })
    .optional(),
}).superRefine((agent, ctx) => {
  // cortex#2406 — REJECT the contradictory pair at LOAD time. An agent that
  // declares BOTH a `github.identityName` (⇒ cortex mints a fresh installation
  // token and sets it as GH_TOKEN) AND a static `env.GH_TOKEN` passthrough has
  // named two different GitHub identities for one session, and exactly one of
  // them wins SILENTLY. That silence IS the identity-confusion class this field
  // exists to close: the agent reads as acting like `atlas[bot]` while actually
  // carrying whatever long-lived credential the static entry resolves to.
  //
  // Refusing the combination is the only honest resolution — any precedence
  // rule still leaves a reader unable to tell which identity a session ran as.
  // The runtime independently re-asserts the same outcome as defence-in-depth
  // (both dispatch paths let the MINTED value win over the passthrough map), so
  // a non-schema caller cannot reintroduce the ambiguity. Two layers, one
  // answer — the same load-time/runtime pairing `agent-env.ts` documents.
  if (agent.github !== undefined && agent.env?.GH_TOKEN !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["env", "GH_TOKEN"],
      message:
        `agent declares BOTH 'github.identityName' (cortex mints a fresh, short-lived ` +
        `GitHub App installation token per dispatch) AND a static 'env.GH_TOKEN' ` +
        `passthrough. Those are two different GitHub identities for one session and ` +
        `only one can win, leaving the agent's effective identity ambiguous. Declare ` +
        `exactly ONE: keep 'github.identityName' for a short-lived, revocable bot ` +
        `identity (preferred), or drop it and keep the static 'env.GH_TOKEN' reference.`,
    });
  }
});
// cortex#245 — the previous `at least one presence block` refine was
// dropped to admit headless agents (bus-only participants with no
// platform presence). A valid headless agent declares `presence: {}` —
// it still runs CC sessions via the dispatch-listener, emits
// envelopes onto the bus, and surfaces on the dashboard, but has no
// human-facing surface.
//
// What changes vs. the pre-#245 schema:
//   - `presence: {}`         was rejected, now ACCEPTED (headless).
//   - `presence:` missing    was rejected, still REJECTED
//                            (the `presence` field on AgentSchema is
//                             required, so an absent key fails at the
//                             field-presence layer, not the refine).
//   - `presnce:` (typo)      was rejected (because the agent ended up
//                            with no `presence` key at all), still
//                            REJECTED for the same reason.
//   - Platform sub-blocks    each enforce their own structural
//                            requirements (token/guildId/...) when
//                            a principal DOES declare a platform.
//
// Net effect: principal-friendliness is preserved for the typo case;
// the relaxation is narrowly scoped to "explicit empty object."

export type Agent = z.infer<typeof AgentSchema>;

// =============================================================================
// Renderers — non-agent-bound surfaces that subscribe and project
// =============================================================================

/**
 * cortex#1789 (S4, ADR-0024 D5) — `RendererKindSchema` stops being a closed
 * `z.enum` over the four in-tree kinds and becomes "any non-empty string" —
 * the STRUCTURAL half of the two-stage validation this slice introduces.
 * Architecture §9.3 still holds (renderers never publish on the bus; they're
 * pure sinks) but "which kinds exist" is now a registry property
 * (`SurfacePluginRegistry.listRenderers()`), not a schema-closed set: a
 * registry-contributed renderer's `kind` can't be enumerated here without
 * importing the registry (`src/adapters/registry.ts` transitively imports
 * THIS file for `DashboardRendererConfig`/etc, so the reverse import would
 * cycle). The REGISTRY pass — `resolveRendererPluginOrThrow` /
 * `resolveRendererPluginAndConfig` (`src/renderers/index.ts`) — is where "is
 * this kind actually installed" is checked, with the same loud failure shape
 * the closed enum used to give a typo.
 *
 * The ADR-0024 §OQ9 fail-safe rule requires ≥2 distinct platform classes
 * covering `local.{principal}.system.>` — that check fires at config-load (MIG-1.10),
 * not in the Zod schema. Unchanged by S4 (ADR-0024 D5, explicitly out of
 * scope for this slice — S6 extends it to distinguish a config error from an
 * install-state error, OQ9).
 */
export const RendererKindSchema = z.string().min(1, "renderers[].kind is required");

export type RendererKind = z.infer<typeof RendererKindSchema>;

/**
 * cortex#1789 (S4) — the generic STRUCTURAL renderer entry: every
 * `renderers[]` array element must be shaped `{kind, ...}` — `kind` a
 * non-empty string, everything else passed through untouched. This is what
 * `CortexConfigSchema.renderers` validates at config-LOAD time, before any
 * `SurfacePluginRegistry` is in hand (`src/common/config/loader.ts`'s
 * `loadCortexShape` — see that file for where the REGISTRY pass runs
 * immediately afterward). Per-kind field validation
 * (`DashboardRendererSchema`/`PagerDutyRendererSchema`/etc, below) now runs
 * ONLY at the registry pass, via each `RendererPlugin.configSchema`
 * (`src/adapters/registry.ts`) — this schema intentionally does NOT
 * discriminate on `kind`, so an out-of-tree kind is structurally welcome
 * even though nothing in this file (or anywhere pre-S6) can validate its
 * fields.
 */
export const RendererSchema = z.object({
  kind: RendererKindSchema,
}).catchall(z.unknown());

/**
 * MIG-7.2d: renamed from `Renderer` → `RendererConfig` so the unprefixed
 * `Renderer` name can refer to the runtime class hierarchy in
 * `src/renderers/`. cortex#1789 (S4) — this is now the LOOSE structural
 * type (`{kind: string} & Record<string, unknown>`), not a discriminated
 * union; per-kind typed configs (`DashboardRendererConfig` etc, below) are
 * what runtime code should reach for when it already knows the kind.
 */
export type RendererConfig = z.infer<typeof RendererSchema>;

// ---------------------------------------------------------------------------
// Renderer visibility — IAW Phase A.4 (cortex#113, cortex#109 §B)
// ---------------------------------------------------------------------------

/**
 * IAW Phase A.4 — per-renderer visibility constraints applied by the
 * surface-router BEFORE invoking `adapter.render(envelope)`. Mirrors the
 * three sovereignty axes myelin's envelope schema carries
 * (`sovereignty.classification`, `sovereignty.data_residency`,
 * `sovereignty.model_class`).
 *
 * **All fields are optional.** An unset field means "no constraint on this
 * axis" — the renderer accepts any value the envelope happens to carry. This
 * keeps the schema additive: renderers without a `visibility:` block behave
 * exactly as they did pre-A.4 (no filtering).
 *
 * Rules (only applied when the corresponding field is set):
 *   - `hide_residency_outside: [iso, ...]`
 *       Drop the envelope when `envelope.sovereignty.data_residency` is
 *       defined AND not in the list. Envelopes with no `data_residency`
 *       (always present per schema today) are not dropped — the schema
 *       requires the field, so this is mostly defensive.
 *   - `require_model_class: [class, ...]`
 *       Drop when `envelope.sovereignty.model_class` is defined AND not in
 *       the list.
 *   - `max_classification: <tier>`
 *       Cap the maximum classification this surface renders. Ordering is
 *       `local < federated < public` per myelin's reach taxonomy:
 *         - `"local"`     → only `local.*` envelopes render
 *         - `"federated"` → `local.*` + `federated.*` render; `public.*` drops
 *         - `"public"`    → all classifications render (no cap)
 *       If unset, no cap is applied (equivalent to `"public"`).
 *
 * Composition: when multiple fields are set, they compose with AND semantics
 * — the envelope must satisfy every active constraint to render.
 *
 * Drop side-effect: the surface-router emits a `system.access.filtered`
 * envelope per drop (carrying `renderer_id`, `envelope_subject`, `reason`)
 * so principals can subscribe to access-decision events for audit/debug.
 *
 * Cortex#109 §B references this as the consumer of myelin's existing
 * sovereignty taxonomy — the schema lifts the values directly, no new enum.
 */
export const RendererVisibilitySchema = z.object({
  /**
   * ISO-3166-1 alpha-2 country codes the surface accepts. When set,
   * envelopes carrying a `sovereignty.data_residency` outside this list are
   * dropped before render. Format-enforced so a typo at config time fails
   * fast rather than silently dropping every envelope.
   */
  hide_residency_outside: z.array(
    z.string().regex(
      /^[A-Z]{2}$/,
      "residency entries must be 2-letter ISO-3166-1 alpha-2 country codes",
    ),
  ).optional(),
  /**
   * Model-class allowlist. When set, envelopes whose
   * `sovereignty.model_class` is outside this list are dropped. Values match
   * myelin's `model_class` enum verbatim (`local-only` / `frontier` / `any`)
   * so a typo fails at config load.
   */
  require_model_class: z.array(
    z.enum(["local-only", "frontier", "any"]),
  ).optional(),
  /**
   * Maximum classification tier this surface will render. Caps reach using
   * myelin's three-tier ordering (`local < federated < public`). Unset =
   * no cap.
   */
  max_classification: z.enum(["local", "federated", "public"]).optional(),
});

export type RendererVisibility = z.infer<typeof RendererVisibilitySchema>;

/**
 * Dashboard renderer — the Mission Control v3 surface. Subscribes to a slice
 * of the bus and projects into Kanban/inbox/status-banner views. Per
 * architecture §9.2: dashboards are activity-centric, not agent-centric.
 */
export const DashboardRendererSchema = z.object({
  kind: z.literal("dashboard"),
  /**
   * cortex#1788 (S3, ADR-0024 OQ10) — optional instance id, defaulting to
   * `kind`. `renderers[]` is an array; two `kind: dashboard` entries would
   * otherwise both construct with the same hardcoded id, colliding in
   * router metrics and making a future `unload` verb ambiguous. Additive,
   * non-breaking — an unset `id` preserves today's behaviour exactly.
   */
  id: z.string().min(1).optional(),
  port: z.number().int().positive().default(8767),
  publicUrl: z.url().optional(),
  subscribe: z.array(z.string().min(1)).default(["local.{principal}.>"]),
  /**
   * Optional projection rules. Each entry maps an event source pattern to
   * a dashboard projection (kanban-card, inbox-row, status-banner, etc.).
   * Free-form here; the dashboard renderer interprets at runtime.
   */
  projections: z.array(z.object({
    source: z.string().min(1),
    into: z.string().min(1),
    column: z.string().optional(),
  })).default([]),
  /**
   * IAW Phase A.4 — optional visibility guardrails (cortex#113 §A.4,
   * cortex#109 §B). Unset = no filtering applied; preserves pre-A.4 behaviour.
   * See {@link RendererVisibilitySchema} for the rule semantics.
   */
  visibility: RendererVisibilitySchema.optional(),
});

export type DashboardRendererConfig = z.infer<typeof DashboardRendererSchema>;

/**
 * cortex#1894 (S12b MOVE, ADR-0024 D5) — the PagerDuty renderer's per-kind
 * schema (`PagerDutyRendererSchema` + `PagerDutyRendererConfig`) is no longer
 * hardcoded here. It extracted to the `metafactory-cortex-renderer-pagerduty`
 * bundle (the FIRST renderer-class extraction) and is now REGISTRY-CONTRIBUTED
 * — the bundle's `RendererPlugin.configSchema` supplies it at the registry
 * pass (`src/renderers/index.ts`'s `resolveRendererPluginAndConfig`), exactly
 * as the four adapter `bindingSchema`s left `SurfacesSchema` for their own
 * bundles. `RendererSchema` above (the loose structural `{kind, ...}` pass)
 * still welcomes a `kind: pagerduty` entry structurally; per-kind field
 * validation (incl. the required `routingKey` secret) happens in the bundle.
 */

/**
 * CLI-tail renderer — local stdout follower. Developer tool; subscribes to the
 * bus and pretty-prints envelopes to stdout.
 */
export const CliTailRendererSchema = z.object({
  kind: z.literal("cli-tail"),
  /** cortex#1788 (S3, ADR-0024 OQ10) — optional instance id, defaulting to
   *  `kind`. See {@link DashboardRendererSchema.id}. */
  id: z.string().min(1).optional(),
  subscribe: z.array(z.string().min(1)).default(["local.{principal}.>"]),
  /**
   * IAW Phase A.4 — optional visibility guardrails. See
   * {@link RendererVisibilitySchema}.
   */
  visibility: RendererVisibilitySchema.optional(),
});

export type CliTailRendererConfig = z.infer<typeof CliTailRendererSchema>;

/**
 * Webhook-out renderer — generic outbound HTTP POST. Subscribes to a slice of
 * the bus and forwards envelopes as JSON to an external URL.
 */
export const WebhookOutRendererSchema = z.object({
  kind: z.literal("webhook-out"),
  /** cortex#1788 (S3, ADR-0024 OQ10) — optional instance id, defaulting to
   *  `kind`. See {@link DashboardRendererSchema.id}. */
  id: z.string().min(1).optional(),
  url: z.url(),
  subscribe: z.array(z.string().min(1)).default([]),
  /** Optional auth header (e.g. `Bearer <token>`). */
  authHeader: z.string().optional(),
  /**
   * IAW Phase A.4 — optional visibility guardrails. See
   * {@link RendererVisibilitySchema}.
   */
  visibility: RendererVisibilitySchema.optional(),
});

export type WebhookOutRendererConfig = z.infer<typeof WebhookOutRendererSchema>;

/**
 * cortex#1789 (S4, ADR-0024 D5) — the pre-S4 discriminated union
 * (`z.discriminatedUnion("kind", [Dashboard, PagerDuty, CliTail, WebhookOut])`)
 * lived HERE, exported as `RendererSchema`/`RendererConfig`. It moved to the
 * top of this section (next to `RendererKindSchema`) and is now the LOOSE
 * structural `{kind: string} & Record<string, unknown>` schema — see that
 * definition's docstring for the two-stage-validation rationale. The four
 * schemas above (`DashboardRendererSchema` etc.) are unchanged and are what
 * each in-tree `RendererPlugin.configSchema` (`src/adapters/registry.ts`)
 * now points at for the REGISTRY-pass validation `RendererSchema` no longer
 * performs on its own.
 */

// =============================================================================
// NATS — bus runtime config
// =============================================================================

/**
 * NATS identity — the agent-level signing material used for envelope identity
 * stamps (per JC's E2E NATS work, myelin MY-400). Optional in v0.1 cortex;
 * required once chain-of-stamps signing (myelin#31) lands.
 *
 * The `seed` and `publicKey` are NKeys (ed25519) provisioned externally and
 * referenced by file path. Cortex never reads the seed material directly into
 * config — it's loaded by NatsLink at connect time.
 */
export const NatsIdentitySchema = z.object({
  /** Path to the NKey seed file (.nk). */
  seedPath: z.string().min(1),
  /**
   * NKey user-identifier public key. NATS NKey user keys are exactly 56
   * characters: a `U` prefix byte plus 55 base32-encoded payload bytes
   * (RFC-4648 alphabet, no padding). Anything shorter is a typo or a
   * placeholder — fail at config load.
   *
   * Reference: `nkeys` package — `Codec.encode(NKeysPrefixByte.User, …)`.
   */
  publicKey: z.string().regex(
    NKEY_PUBKEY_REGEX,
    "publicKey must be a 56-char NKey user identifier (U + 55 base32 chars)",
  ),
});

export type NatsIdentity = z.infer<typeof NatsIdentitySchema>;

/**
 * NATS / myelin subscriber configuration. Mirrors `AgentConfig.nats` shape from
 * grove-v2 plus the new `identity` block.
 */
export const NatsConfigSchema = z.object({
  jetstreamTimeoutMs: z.number().int().positive().optional(),
  url: z.string().min(1).refine(
    (s) => s.startsWith("nats://") || s.startsWith("tls://"),
    { message: "nats.url must start with nats:// or tls://" },
  ),
  /** Bearer token for connect-time auth. Optional; deprecated in favour of `identity`. */
  token: z.string().optional(),
  /** Connection name surfaced on the server's varz endpoint. */
  name: z.string().default("cortex"),
  /**
   * Subject patterns to subscribe to. Default empty (pull-only, cortex#337).
   * `{principal}` / `{stack}` are substituted at runtime.
   *
   * IAW CFG.b.2/CFG.b.3 — this is the single place subject overrides live, and
   * the validator (`NatsSubjectsSchema`) fails LOUDLY on a malformed entry or a
   * duplicate pattern. A duplicate here double-binds the boot subscriber and
   * delivers every envelope twice (the double-message problem, cortex#491), so
   * it is rejected at load rather than silently double-publishing.
   */
  subjects: NatsSubjectsSchema,
  /** Optional NKey identity for envelope signing (MY-400). */
  identity: NatsIdentitySchema.optional(),
  /**
   * cortex#86 — path to a NATS user `.creds` file for operator-mode connect
   * auth. When set, the daemon authenticates via `credsAuthenticator(...)`
   * instead of anonymous / bearer-token. Leading `~/` expands to `$HOME`;
   * the `NatsLink` loader enforces chmod 600 on POSIX. Wins over `token`
   * when both are set (warn log explains precedence).
   *
   * MIRROR: `AgentConfigSchema.nats.credsPath` in `./config.ts`. Drop both
   * on MIG-7.2e alongside `identity` and `accountSigningKeyPath`.
   */
  credsPath: z.string().optional(),
  /**
   * Absolute path to operator account signing nkey file. Loaded into daemon
   * memory only. File MUST be chmod 600 (loader enforces). Optional — when
   * absent, cortex creds mutation subcommands return exit 2.
   *
   * The account signing key is what mints per-agent NATS user JWTs (C-067,
   * cortex#58 D7 + §6.3). It is the most sensitive key material cortex
   * holds; it must never be logged, persisted to disk by cortex, or shipped
   * to any renderer. See `src/common/config/account-signing-key.ts` for the
   * loader that enforces chmod 600 and SA-prefix.
   *
   * MIRROR: `AgentConfigSchema.nats.accountSigningKeyPath` in `./config.ts`.
   * Drop both on MIG-7.2e.
   */
  accountSigningKeyPath: z.string().optional(),
});

export type NatsConfig = z.infer<typeof NatsConfigSchema>;

// =============================================================================
// Bus — application-level stream/consumer provisioning
// =============================================================================

/**
 * Review-task JetStream provisioning knobs. These tune cortex's
 * CODE_REVIEW stream + per-agent durable consumers; the MyelinRuntime
 * connection itself still lives under `nats:`.
 */
export const BusReviewConfigSchema = z.object({
  stream: z.object({
    /** Stream name that carries tasks.code-review.* envelopes. */
    name: z.string().min(1).default("CODE_REVIEW"),
    /** How long unclaimed review-task messages remain in JetStream. */
    maxAgeSeconds: z
      .number()
      .int("bus.review.stream.maxAgeSeconds must be an integer number of seconds")
      .positive("bus.review.stream.maxAgeSeconds must be positive")
      .default(86_400),
    /** Finite storage cap; avoids account-level reservation failures. */
    maxBytes: z
      .number()
      .int("bus.review.stream.maxBytes must be an integer number of bytes")
      .positive("bus.review.stream.maxBytes must be positive")
      .default(DEFAULT_STREAM_MAX_BYTES),
  }).default({
    name: "CODE_REVIEW",
    maxAgeSeconds: 86_400,
    maxBytes: DEFAULT_STREAM_MAX_BYTES,
  }),
  consumer: z.object({
    /** Delivery attempts before JetStream stops redelivering the task. */
    maxDeliver: z
      .number()
      .int("bus.review.consumer.maxDeliver must be an integer")
      .positive("bus.review.consumer.maxDeliver must be positive")
      .default(5),
  }).default({ maxDeliver: 5 }),
});

/**
 * Review-lifecycle JetStream provisioning knobs (cortex#835 / pilot#154).
 * Tune cortex's REVIEW_LIFECYCLE stream — the durable-history stream that
 * carries the verdict + dispatch-lifecycle envelopes a downstream reactor
 * (pilot's verdict watch) wants to replay from a durable consumer instead
 * of racing a transient core-NATS subscription.
 *
 * Subjects (derived at boot from the stack identity, NOT configured here):
 *   - `local.{principal}.{stack}.review.verdict.>`   (the verdict family)
 *   - `local.{principal}.{stack}.code.pr.review.>`   (sage's `code` domain)
 *   - `local.{principal}.{stack}.dispatch.task.>`    (dispatch lifecycle)
 *
 * These NEVER overlap the CODE_REVIEW stream, which owns the disjoint
 * `…tasks.code-review.>` namespace (JetStream rejects overlapping subjects
 * across streams — the two streams partition the subject space cleanly).
 *
 * Posture mirrors `BusReviewConfigSchema.stream` EXACTLY (Interest
 * retention, File storage, 24h max_age, finite 64 MiB max_bytes). There
 * is intentionally NO `consumer` sub-block: cortex provisions the stream
 * only; the durable consumers that read it are the DOWNSTREAM reactor's
 * concern (pilot's durable-consumer upgrade — the cortex#835 follow-up).
 */
export const BusLifecycleConfigSchema = z.object({
  stream: z.object({
    /**
     * Stream name that carries the verdict + dispatch.task lifecycle
     * envelopes. MUST differ from `bus.review.stream.name` (the streams
     * own disjoint subject spaces; a shared name would clash on add).
     */
    name: z.string().min(1).default("REVIEW_LIFECYCLE"),
    /** How long lifecycle/verdict history remains replayable in JetStream. */
    maxAgeSeconds: z
      .number()
      .int("bus.lifecycle.stream.maxAgeSeconds must be an integer number of seconds")
      .positive("bus.lifecycle.stream.maxAgeSeconds must be positive")
      .default(86_400),
    /** Finite storage cap; avoids account-level reservation failures. */
    maxBytes: z
      .number()
      .int("bus.lifecycle.stream.maxBytes must be an integer number of bytes")
      .positive("bus.lifecycle.stream.maxBytes must be positive")
      .default(DEFAULT_STREAM_MAX_BYTES),
  }).default({
    name: "REVIEW_LIFECYCLE",
    maxAgeSeconds: 86_400,
    maxBytes: DEFAULT_STREAM_MAX_BYTES,
  }),
});

/**
 * dev.implement JetStream provisioning knobs (F-2.2, cortex#835 → cortex#865).
 * Tune cortex's DEV_IMPLEMENT stream — the durable-history stream that carries
 * the `tasks.dev.implement` request envelopes the agentic dev-loop's dev-agent
 * consumer (F-2.1, cortex#853) binds a DURABLE pull consumer against, instead
 * of racing a transient core-NATS subscription against a virgin broker.
 *
 * Subjects (derived at boot from the stack identity, NOT configured here):
 *   - `local.{principal}.{stack}.tasks.dev.>`   (the dev task family)
 *
 * This NEVER overlaps the CODE_REVIEW stream (`…tasks.code-review.>`) NOR the
 * REVIEW_LIFECYCLE stream (`…review.verdict.>` / `…code.pr.review.>` /
 * `…dispatch.task.>`): JetStream rejects overlapping subjects across streams,
 * and `tasks.dev.` and `tasks.code-review.` diverge at segment 5 (the token
 * after `tasks.`), so no subject of one is a prefix of any subject of another.
 *
 * Posture mirrors `BusReviewConfigSchema.stream` EXACTLY (Interest retention,
 * File storage, 24h max_age, finite 64 MiB max_bytes). There is intentionally
 * NO `consumer` sub-block: cortex provisions the stream only; the durable
 * consumer that reads it is the dev-agent's concern (F-2.1, cortex#853).
 */
export const BusDevImplementConfigSchema = z.object({
  stream: z.object({
    /**
     * Stream name that carries the `tasks.dev.implement` request envelopes.
     * MUST differ from `bus.review.stream.name` (the streams own disjoint
     * subject spaces; a shared name would clash on `streams.add`).
     */
    name: z.string().min(1).default("DEV_IMPLEMENT"),
    /** How long unclaimed dev-task messages remain replayable in JetStream. */
    maxAgeSeconds: z
      .number()
      .int("bus.devImplement.stream.maxAgeSeconds must be an integer number of seconds")
      .positive("bus.devImplement.stream.maxAgeSeconds must be positive")
      .default(86_400),
    /** Finite storage cap; avoids account-level reservation failures. */
    maxBytes: z
      .number()
      .int("bus.devImplement.stream.maxBytes must be an integer number of bytes")
      .positive("bus.devImplement.stream.maxBytes must be positive")
      .default(DEFAULT_STREAM_MAX_BYTES),
  }).default({
    name: "DEV_IMPLEMENT",
    maxAgeSeconds: 86_400,
    maxBytes: DEFAULT_STREAM_MAX_BYTES,
  }),
});

export const BusConfigSchema = z.object({
  review: BusReviewConfigSchema.default({
    stream: {
      name: "CODE_REVIEW",
      maxAgeSeconds: 86_400,
      maxBytes: DEFAULT_STREAM_MAX_BYTES,
    },
    consumer: { maxDeliver: 5 },
  }),
  lifecycle: BusLifecycleConfigSchema.default({
    stream: {
      name: "REVIEW_LIFECYCLE",
      maxAgeSeconds: 86_400,
      maxBytes: DEFAULT_STREAM_MAX_BYTES,
    },
  }),
  // F-2.2 (cortex#835 → cortex#865) — DEV_IMPLEMENT stream knobs. Sibling of
  // the REVIEW_LIFECYCLE block (cortex#851); both provision a SECOND durable
  // stream over a disjoint subject space so a downstream durable consumer can
  // replay history. Stream-only (no consumer sub-block) — the dev-agent's
  // durable consumer (F-2.1, cortex#853) owns the consumer side.
  devImplement: BusDevImplementConfigSchema.default({
    stream: {
      name: "DEV_IMPLEMENT",
      maxAgeSeconds: 86_400,
      maxBytes: DEFAULT_STREAM_MAX_BYTES,
    },
  }),
});

export type BusConfig = z.infer<typeof BusConfigSchema>;
export type BusReviewConfig = z.infer<typeof BusReviewConfigSchema>;
export type BusLifecycleConfig = z.infer<typeof BusLifecycleConfigSchema>;
export type BusDevImplementConfig = z.infer<typeof BusDevImplementConfigSchema>;

// =============================================================================
// Cross-cutting infra blocks — carried forward in same shape as AgentConfig
// =============================================================================
//
// MIRROR NOTE: during the MIG-7.2 overlap window, these schemas live in two
// places: here as standalone exports, and inline inside `AgentConfigSchema`
// in `./config.ts`. Field additions/changes MUST be applied to BOTH until
// MIG-7.2e retires AgentConfig. Each block below carries a `MIRROR:` breadcrumb
// pointing at the corresponding section in config.ts so a grep for `MIRROR:`
// surfaces every overlap site.
//
// Removed at MIG-7.2e together with the inline copies. (Holly review.)

/**
 * Claude runtime config — passed to spawned CC sessions. Identical shape to
 * grove-v2's `AgentConfig.claude` block; not refactored at MIG-7.2 because the
 * shape is already correct (no agent-bound coupling to break).
 *
 * MIRROR: see `AgentConfigSchema.claude` in `./config.ts`. Drop both on 7.2e.
 */
export const ClaudeConfigSchema = z.object({
  timeoutMs: z.number().int().positive().default(120_000),
  asyncTimeoutMs: z.number().int().positive().default(900_000),
  additionalArgs: z.array(z.string()).default([]),
  allowedTools: z.array(z.string()).default([]),
  disallowedTools: z.array(z.string()).default([]),
  bashAllowlist: z.object({
    rules: z.array(z.object({
      pattern: z.string(),
      repos: z.array(z.string()).optional(),
    })).default([]),
    repos: z.array(z.string()).default([]),
  }).optional(),
  allowedDirs: z.array(z.string()).default([]),
  readOnlyDirs: z.array(z.string()).default([]),
  /**
   * cortex#2097 — dedicated per-stack workspace dir. Dispatch's cwd fallback
   * when NO dir resolves (`dirRestrictions`/`allowedDirs` all empty — a bare
   * stack), so an unconfigured stack's CC session never inherits the daemon's
   * own cwd (`$HOME` / the cortex repo). Optional; `~` expands. Absent ⇒ the
   * canonical default `~/.local/share/metafactory/cortex/<slug>/workspace`
   * (see `canonicalWorkspaceDir` in `../data-path`).
   */
  workspaceDir: z.string().optional(),
});

export type ClaudeConfig = z.infer<typeof ClaudeConfigSchema>;

/**
 * Attachments config — identical shape to AgentConfig.attachments.
 * MIRROR: see `AgentConfigSchema.attachments` in `./config.ts`. Drop both on 7.2e.
 */
export const AttachmentsConfigSchema = z.object({
  enabled: z.boolean().default(true),
  maxFileSizeBytes: z.number().int().positive().default(10 * 1024 * 1024),
  maxTotalSizeBytes: z.number().int().positive().default(25 * 1024 * 1024),
  maxAttachmentsPerMessage: z.number().int().positive().default(10),
});

export type AttachmentsConfig = z.infer<typeof AttachmentsConfigSchema>;

/**
 * Execution backends — identical shape to AgentConfig.execution.
 * MIRROR: see `AgentConfigSchema.execution` in `./config.ts`. Drop both on 7.2e.
 */
export const ExecutionConfigSchema = z.object({
  default: z.string().default("local"),
  backends: z.array(z.object({
    name: z.string(),
    type: z.enum(["cloudflare", "e2b", "ssh", "custom"]),
    endpoint: z.string(),
  })).default([]),
  /**
   * cortex#2195 (RFC-0005 §2.5) — the model-placement EXECUTE gate map. When
   * present, the dispatch listener refuses (`policy_denied`/term) any dispatch
   * whose selected harness is `frontier`-placement but whose envelope demands
   * local execution (`frontier_ok`/`model_class`). Config-declared; there is NO
   * hardcoded model list — a harness id absent from `harnesses` falls to
   * `default` (fail-closed `frontier`). OMITTED ⇒ the gate is inert (dispatch is
   * byte-identical). See `src/runner/model-placement-gate.ts`.
   */
  model_placement: z.object({
    /** Selected `SessionHarness.id` → placement class. */
    harnesses: z.record(z.string(), z.enum(["frontier", "local"])).default({}),
    /** Placement for an id absent from `harnesses`. Fail-closed default. */
    default: z.enum(["frontier", "local"]).default("frontier"),
  }).optional(),
});

export type ExecutionConfig = z.infer<typeof ExecutionConfigSchema>;
export type ModelPlacementSchemaConfig = NonNullable<ExecutionConfig["model_placement"]>;

/**
 * EBH-2 (cortex#2344, epic #2341) — the `SessionSandbox` staged-rollout knob
 * (design-session-sandbox.md DD-5, -platforms.md §6 "Config"). Lives in the
 * `system/system.yaml` layer (repo CLAUDE.md's config-split table) beside
 * `execution`/`plugins` — whole-stack blast radius, machine-wide.
 *
 * `mode: "off"` (default) is the cortex#2344 HARD HOLD: this build ships
 * only the `none` `SessionSandbox` backend (`src/runner/session-sandbox.ts`),
 * which never enforces anything regardless of this value — `off` is simply
 * the honest, non-misleading default until EBH-3 lands a backend capable of
 * `audit`/`enforce`. NO template or example in this repo may set a
 * non-`"off"` mode (cortex#2344 acceptance criterion) — flipping it is a
 * principal decision (design-session-sandbox.md §6 rollout), never an
 * agent-authored default.
 *
 * `backend: "auto"` defers to the boot capability probe
 * (`getSandboxCapabilityProbe`/`resolveSandboxBackend`) — which, in this
 * build, always resolves to `"none"` regardless of what it detects (see
 * that module's HARD HOLD doc). An explicit non-`"auto"`/`"none"` value is
 * accepted by the schema (so a `system.yaml` written against the FUTURE
 * shape doesn't fail to parse today) but has NO effect yet — EBH-3 is what
 * makes `resolveSandboxBackend` branch on it.
 *
 * EBH-4 (cortex#2346) adds `egressAllow` — extra hostnames for the L3
 * egress-filtering proxy (`src/runner/egress-proxy.ts`), ON TOP OF the
 * static compatibility-contract seed (`SANDBOX_EGRESS_ALLOW_SEED`,
 * `session-sandbox.ts`: `api.anthropic.com`, `github.com`, …) every session
 * already carries. **Posture-visibility, not a posture flip — mirrors
 * EBH-6b's `policy.sovereignty.enforce` pattern** (`PolicySchema.sovereignty`
 * below): the schema exists and is parseable so a `system.yaml` CAN declare
 * additional allowed hosts, but — exactly like `mode`/`backend` above —
 * **no live dispatch path threads this config block into
 * `CCSessionOpts`/`deriveSandboxProfile` yet.** `deriveSandboxProfile`
 * currently reads `CCSessionOpts.egressAllow` (a per-call override, e.g. for
 * tests or a future dispatch-path wiring), never this config field directly.
 * Wiring `system.sandbox.egressAllow` (and `mode`) from a loaded config into
 * a live `CCSessionOpts` is the SAME deferred step EBH-3a already deferred
 * for `mode`/`backend` — a principal decision, not an agent-authored default
 * (design-session-sandbox.md §6 rollout). `default([])` keeps an absent/
 * empty block byte-identical to "seed-only allowlist", the safe default.
 */
export const SandboxConfigSchema = z.object({
  mode: z.enum(["off", "audit", "enforce"]).default("off"),
  backend: z
    .enum(["auto", "macos-sbpl", "linux-bwrap", "container-delegated", "none"])
    .default("auto"),
  egressAllow: z.array(z.string()).default([]),
});

export type SandboxConfig = z.infer<typeof SandboxConfigSchema>;

// =============================================================================
// Inference — model-provider config (API-P0.2, epic #2055, Phase 0, D6)
// =============================================================================
//
// The machine/substrate-layer `inference` block. Lives in the SAME layer as
// `claude`/`execution` (repo CLAUDE.md §"Configuration files" — substrate,
// whole-stack blast radius), NOT a per-stack file. Consumed by the provider
// registry (→ API-P0.4) and harness (→ API-P1.3).
//
// Security posture (design §"Secrets and egress", D6):
//   - `providers.*.apiKey` and every `providers.*.headers.*` value is a SECRET
//     REFERENCE (`env:NAME`, see {@link SecretRefSchema}), never a literal.
//     Resolution to the value happens at CALL TIME in the harness
//     ({@link resolveSecretRef}); the parsed/serialized config holds only the
//     reference, so a config dump/log shows `env:NAME`, never the secret.
//   - `providers.*.baseUrl` is a reviewed MODEL-EGRESS destination — this block
//     is the single place those destinations are declared, so a security review
//     of egress has one file to read.
//   - Profiles are POLICY-BEARING: `modelClass` (restricted to
//     `local-only`/`frontier`/`any`) and `dataResidency` carry the class + data
//     residency the registry/harness enforce.
//
// Phase-0 decisions baked in (issue #2057 stop-and-ask):
//   - Q2 capabilities are CONFIGURED-ONLY (an optional static override), never
//     probed at startup.
//   - Q5 provider-specific knobs live under ONE namespaced opaque `options`
//     escape hatch per profile — no vendor wire fields as first-class config.

// API-P1.3 (#2063) — the `inference` schema definitions were MOVED to the
// dependency-free leaf `../inference/inference-config-schema.ts` so the legacy
// `AgentConfigSchema` (in `./config.ts`) can also carry an `inference` block
// without forming a config↔cortex-config import cycle. Re-exported here (from the
// local imports at the top of this file) so every existing
// `import … from "../types/cortex-config"` (registry, tests, harness) keeps
// resolving unchanged. See that file for the full doc + security posture.
export {
  ProviderCapabilitiesOverrideSchema,
  InferenceProviderSchema,
  InferenceProfileSchema,
  InferenceConfigSchema,
};
export type {
  ProviderCapabilitiesOverride,
  InferenceProvider,
  InferenceProfile,
  InferenceConfig,
};

/**
 * cortex#1792 (S6, ADR-0024 D3/OQ6/OQ9) — the `system.plugins.external` gate.
 * Lives in the `system/system.yaml` config layer (repo CLAUDE.md's config-
 * split table — substrate/machine-wide, whole-stack blast radius), alongside
 * `execution`/`attachments`/`nats`/`bus`.
 *
 * Renamed from the wave plan's `system.adapters.external` (ADR-0024's
 * "SCOPE AMENDED" ratification, 2026-07-11) — the flag gates renderer
 * bundles too, so an adapter-scoped name would be a lie (it gates BOTH
 * plugin kinds, D5).
 *
 * `external: false` (default) is the secure posture: only in-tree plugin
 * registrations (`createDefaultSurfacePluginRegistry`) load. Flipping it on
 * opts a stack into `await import()`-ing arbitrary installed bundle code at
 * boot (`src/adapters/loader.ts`) — full daemon authority, no sandbox
 * (ADR-0024 D4). **Exception (OQ9, ratified):** a first-party RENDERER
 * bundle (checkable via `loader.ts`'s `isFirstPartyRendererBundle` — an
 * in-tree allowlist, never the bundle's own manifest/tier) loads even when
 * this flag is off, because "don't load third-party code" (secure for
 * adapters) is fail-open for a paging sink (a stack with an uninstalled or
 * unloaded pager silently never pages).
 *
 * cortex#2347 (EBH-5, ADR-0024 D4 "named future escalation: registry
 * signing") — `signing` is the staged posture gating bundle SIGNATURE
 * verification (`src/common/registry/bundle-signature.ts`), mirroring
 * `SecurityPostureSchema.signing` (`./config.ts`) exactly: `off` (default —
 * byte-identical to pre-EBH-5 behaviour, `plugin-signing.ts` is never
 * consulted) · `permissive` (verify + log every outcome, NEVER refuse a
 * bundle on a bad/missing signature — the shadow rung to prove
 * verification against real installed bundles before gating anything) ·
 * `enforce` (refuse to load any bundle whose `cortex-plugin.sig` is
 * missing, malformed, tampered, or signed by a key outside the in-tree
 * trust root). This is INDEPENDENT of `external`: signature verification
 * (when non-`off`) applies to every bundle the loader considers, first-
 * party or not — it is an ADDITIONAL gate layered on top of the existing
 * org-trust / first-party checks, never a replacement for them, and never
 * a new way to GRANT the first-party exemption (`isFirstPartyBundle` and
 * its allowlist readers are untouched by this field).
 */
export const PluginsConfigSchema = z.object({
  external: z.boolean().default(false),
  signing: z.enum(["off", "permissive", "enforce"]).default("off"),
});

export type PluginsConfig = z.infer<typeof PluginsConfigSchema>;

/**
 * GitHub agent-detection heuristics — extracted from `GithubConfigSchema` so
 * it can use `emptyDefault` cleanly when nested. Identical defaults to grove-v2.
 *
 * MIRROR: see `AgentConfigSchema.github.agentDetection` (inline) in `./config.ts`.
 * Drop both on 7.2e.
 */
export const AgentDetectionSchema = z.object({
  commitTrailers: z.array(z.string()).default(["Co-Authored-By: Claude"]),
  branchPatterns: z.array(z.string()).default(["^feat/(g|f|i)-\\d+"]),
  commentPatterns: z.array(z.string()).default(["^Starting:", "^Completed:"]),
});

export type AgentDetection = z.infer<typeof AgentDetectionSchema>;

/**
 * MIG-5.6 (C-106): local GitHub-webhook receiver — extracted so it can
 * nest cleanly under `GithubConfigSchema` and stay MIRRORed with the
 * inline shape in `AgentConfigSchema.github.receiver`. Defaults are
 * opt-in: `enabled=false`, `127.0.0.1:8770`.
 *
 * MIRROR: see `AgentConfigSchema.github.receiver` (inline) in `./config.ts`.
 * Drop both on 7.2e.
 */
export const GithubReceiverSchema = z.object({
  enabled: z.boolean().default(false),
  port: z.number().int().positive().default(8770),
  hostname: z.string().default("127.0.0.1"),
});

export type GithubReceiver = z.infer<typeof GithubReceiverSchema>;

/**
 * GitHub webhook surface — identical shape to AgentConfig.github.
 * MIRROR: see `AgentConfigSchema.github` in `./config.ts`. Drop both on 7.2e.
 */
export const GithubConfigSchema = z.object({
  webhookSecret: z.string().default(""),
  repos: z.array(z.string()).default([]),
  agentDetection: emptyDefault(AgentDetectionSchema),
  receiver: emptyDefault(GithubReceiverSchema),
});

export type GithubConfig = z.infer<typeof GithubConfigSchema>;

/**
 * Filesystem paths — identical shape to AgentConfig.paths but cortex-named
 * (default logDir `~/.config/cortex/logs` vs grove-v2's `~/.config/grove/logs`).
 * MIRROR: see `AgentConfigSchema.paths` in `./config.ts`. Drop both on 7.2e.
 */
export const PathsConfigSchema = z.object({
  // XDG wave-5 (#1902): the published-events buffer is DATA and moves under the
  // metafactory data root. Kept byte-identical to `AgentConfigSchema.paths`
  // (config.ts) and `PUBLISHED_EVENTS_DIR_DEFAULT` (common/data-path.ts) — no
  // divergence. Value-migrator rewrites pinned legacy values; reader is
  // existence-gated for a pre-cutover box.
  publishedEventsDir: z.string().default("~/.local/share/metafactory/cortex/events/published"),
  // XDG wave-5 (#1903): logs are STATE — moved under the metafactory state root.
  // Kept byte-identical to `AgentConfigSchema.paths.logDir` (config.ts) and
  // `LOG_DIR_DEFAULT` (common/state-path.ts) — no divergence.
  logDir: z.string().default("~/.local/state/metafactory/cortex/logs"),
});

export type PathsConfig = z.infer<typeof PathsConfigSchema>;

// =============================================================================
// PolicySchema — IAW Phase C.2a (refs cortex#115)
// =============================================================================

/**
 * Session-construction parameters attached to a principal.
 *
 * IAW Phase C.2b — schema extension (cortex#243a). Carries the
 * legacy `allowedDirs`, `allowedSkills`, `bashGuard`, and
 * `bashAllowlist` knobs that grove-v2 hung off `presence.discord.dm`
 * + `presence.discord.roles[].users[]`. The cutover moves these
 * onto the principal so the dispatch path — not the adapter — picks
 * them up when a CC session is constructed.
 *
 * Used by `PolicyPrincipalSchema.session_config.{default,dm}`
 * (see `docs/design-policy-cutover.md` §5.3 + §12.2). Splitting
 * `default` vs `dm` lets a principal carry a broader bash
 * allowlist in 1:1 DMs than they get in channels — the divergence
 * Andreas's live config exercises today.
 */
const SessionConfigShape = z.object({
  /**
   * Absolute or `~/`-prefixed directory paths the principal may
   * touch in a CC session. The dispatch path expands `~/` and
   * passes the result to `claude --add-dir`. Unset → no
   * per-principal restriction; the global default applies.
   */
  allowed_dirs: z.array(z.string()).optional(),
  /**
   * Skill ids the principal is allowed to load into a CC session.
   * Matches the runner's skill-resolution pass. Unset → no
   * per-principal restriction.
   */
  allowed_skills: z.array(z.string()).optional(),
  /**
   * Whether the cortex bash-guard hook is active for this
   * principal's sessions. Defaults to `true` — guard ON unless
   * a principal explicitly opts out (e.g. for their own
   * principal in a DM). Preserves the legacy `bashGuard` default.
   */
  bash_guard: z.boolean().default(true),
  /**
   * Optional bash command allowlist. Each rule pairs a regex
   * `pattern` with an optional `repos[]` scope; if `repos` is
   * present the rule only matches when the session is anchored
   * to one of those repos. Top-level `repos[]` carries the
   * always-allowed repo set (e.g. principal's own work tree).
   *
   * Shape mirrors grove-v2's `presence.discord.dm.operatorRole.
   * bashAllowlist` so the cortex#243 migration CLI can copy
   * values across without re-shaping. The runner-side guard
   * consumes this directly post-C.2b (cortex#244).
   */
  bash_allowlist: z.object({
    rules: z.array(z.object({
      pattern: z.string(),
      repos: z.array(z.string()).optional(),
    })).default([]),
    repos: z.array(z.string()).default([]),
  }).optional(),
});

/**
 * A principal — identity-bearing actor the PolicyEngine authorises.
 * Top-level on `cortex.yaml.policy.principals[]` post-C.2a; the
 * PolicyEngine consumes the parsed shape via the
 * `policyEngineFromConfig` factory.
 *
 * Mirrors the `Principal` type from `src/common/policy/types.ts`
 * (C.1); kept as a Zod schema here so config parse validation is
 * authoritative.
 *
 * IAW Phase C.2b — schema extension (cortex#243a). Two additive
 * fields land here:
 *
 *   - `platform_ids` — open record of `<platform_name>: string[]`,
 *     letting any current or future adapter (Discord, Mattermost,
 *     Slack, MCP, HTTP, email, voice, cron, webhook, …) attach a
 *     list of platform-native user ids to a principal. The
 *     pressure-test §15.5 finding flips this to an open `z.record`
 *     so adding a new adapter never requires a schema bump.
 *   - `session_config` — split `{ default, dm? }` carrying CC
 *     session construction parameters (§5.3 + §12.2). `default`
 *     is the channel/group context baseline; optional `dm` overrides
 *     when the message arrived via a 1:1 DM. The dispatch path picks
 *     the right one so adapters stop deciding this.
 *
 * **Convention — federation peers do NOT carry `platform_ids`.**
 * A principal that represents a remote principal's stack (a
 * federation peer) is authenticated by the `signed_by[]` chain's
 * stack NKey, not by any platform-side identity. Setting
 * `platform_ids` on such a principal is meaningless at best and
 * misleading at worst; the schema does not refuse it (principals
 * may carry both during transition) but the migration CLI
 * (cortex#243) emits peer principals with empty `platform_ids`
 * and the dispatch path never consults the field for federated
 * traffic.
 *
 * See `docs/design-policy-cutover.md` §16 for the locked-in schema
 * delta this implements.
 */
export const PolicyPrincipalSchema = z.object({
  /**
   * Stable principal id. Letter-prefix lowercase alphanumeric +
   * hyphen — matches the agent id grammar tightened in cortex#149
   * (AgentSchema.id letter-prefix trilogy). A verified
   * `signed_by[].principal` field with `did:mf:<name>` resolves to
   * this id by stripping the prefix.
   */
  id: z.string().regex(
    LETTER_PREFIX_ID_REGEX,
    "principal id must be lowercase alphanumeric + hyphen, starting with a letter (e.g. 'luna', 'echo')",
  ),
  /**
   * The owning principal id. Same letter-prefix grammar as a
   * principal id (mirrors `PrincipalConfigSchema.id`), so a parsed
   * entry can't carry a malformed home_principal that downstream
   * code would have to defend against.
   */
  home_principal: z.string().regex(
    LETTER_PREFIX_ID_REGEX,
    "principal.home_principal must match the principal id grammar (lowercase alphanumeric + hyphen, starting with a letter)",
  ),
  /**
   * Stack identity in `{principal_id}/{stack_id}` form — same shape
   * as `StackConfigSchema.id` (Phase A.5).
   */
  home_stack: z.string().regex(
    /^[a-z][a-z0-9_-]*\/[a-z][a-z0-9_-]*$/,
    "principal.home_stack must match {principal_id}/{stack_id} format",
  ),
  /**
   * Stack signing NKey public key. **Declared at C.2a for forward
   * compat — not yet consumed by any verification path.** B.1c
   * cryptoVerify currently reads `agents[].nkey_pub` from the
   * agent registry (`src/bus/verify-signed-by-chain.ts`); C.2b/C.3
   * will migrate the signature-verification lookup to
   * `policy.principals[].nkey_pub` and retire the agent-side
   * field. Until then, declaring `nkey_pub` on a principal parses
   * cleanly but nothing gates on it (Echo cortex#219 round 1).
   *
   * Same regex as `StackConfigSchema.nkey_pub` (56-char U-prefixed
   * base32).
   */
  nkey_pub: z.string().regex(
    NKEY_PUBKEY_REGEX,
    "principal.nkey_pub must be a base32 NKey public key (U-prefixed, 56 chars total)",
  ).optional(),
  /**
   * Role ids the principal holds. Each id must resolve to a
   * `RoleDefinition` in the same policy block; cross-validation
   * via `.refine()` below catches dangling refs at parse time.
   */
  role: z.array(
    z.string().regex(
      LETTER_PREFIX_ID_REGEX,
      "principal.role[] entries must be role ids — lowercase alphanumeric + hyphen, starting with a letter",
    ),
  ).default([]),
  /**
   * Peer principal ids this principal trusts. Cross-validation
   * via `.refine()` ensures every entry resolves to a known
   * principal in the same block.
   */
  trust: z.array(
    z.string().regex(
      LETTER_PREFIX_ID_REGEX,
      "principal.trust[] entries must be principal ids — same grammar as principal.id",
    ),
  ).default([]),
  /**
   * Platform-native user ids this principal answers for, keyed by
   * platform name. **Open record by deliberate design (§15.5)** —
   * any letter-prefix lowercase platform name is accepted, so
   * adding a new adapter (Discord, Mattermost, Slack, MCP, HTTP,
   * email, voice, cron, webhook, …) does not require a schema
   * change. Values are platform-native string ids (e.g. Discord
   * snowflakes), opaque to cortex; the adapter that owns the
   * platform decides what they mean.
   *
   * Uniqueness across the policy block is enforced by
   * `PolicySchema.superRefine` below: no `(platform_name, platform_id)`
   * tuple may appear in two principals.
   *
   * **Convention — federation peer principals SHOULD NOT carry
   * `platform_ids`.** Their identity is asserted via the
   * `signed_by[]` chain's stack NKey, not via platform ids. The
   * schema does not enforce this (principals may carry transition
   * state); the migration CLI and dispatch path simply do not
   * populate or consult it for peers.
   */
  platform_ids: z.record(
    z.string().regex(
      LETTER_PREFIX_ID_REGEX,
      "platform name must be lowercase alphanumeric + hyphen, starting with a letter (e.g. 'discord', 'mattermost', 'mcp', 'email')",
    ),
    z.array(z.string()).default([]),
  ).default({}),
  /**
   * CC session construction parameters, split between the
   * channel/group context (`default`) and an optional 1:1 DM
   * override (`dm`). The dispatch-listener picks the right block
   * when constructing a session for a verified principal; adapters
   * no longer decide this. See `docs/design-policy-cutover.md`
   * §5.3 + §12.2 for the channel-vs-DM divergence Andreas's
   * config exercises.
   */
  session_config: z.object({
    default: SessionConfigShape,
    dm: SessionConfigShape.optional(),
  }).optional(),
});

export type PolicyPrincipal = z.infer<typeof PolicyPrincipalSchema>;

/**
 * A role definition. Roles bind capability sets to a name that
 * principals reference. The C.1 PolicyEngine computes a principal's
 * effective capabilities as the union of all referenced roles'
 * capabilities.
 */
export const PolicyRoleSchema = z.object({
  id: z.string().regex(
    LETTER_PREFIX_ID_REGEX,
    "role id must be lowercase alphanumeric + hyphen, starting with a letter (e.g. 'operator', 'code-reviewer')",
  ),
  /**
   * Capability ids granted by this role. Convention follows
   * Phase A.6 capability ids — `<domain>.<entity>` dotted
   * lowercase. The C.1 engine matches `Intent.capability`
   * literally against this list; future PRs may add glob
   * expansion.
   */
  capabilities: z.array(z.string().min(1)).default([]),
});

export type PolicyRole = z.infer<typeof PolicyRoleSchema>;

/**
 * Top-level policy block — `cortex.yaml.policy`. Replaces per-
 * adapter `roles[]` post-C.2b (the cutover). At C.2a both shapes
 * coexist; this block parses optionally and the PolicyEngine
 * factory below builds an engine when the block is present and
 * non-empty.
 *
 * Cross-validation at C.2a:
 *   - Every `principal.role[]` id resolves to a declared role.
 *   - Every `principal.trust[]` id resolves to a declared principal.
 * Dangling refs fail at parse time with a clear pointer at the
 * offending principal.
 *
 * Phase D extends with `policy.federated.networks[]` per the
 * Q4 lock-in (`docs/design-internet-of-agentic-work.md` §3.4).
 */
/**
 * A single peer in a federation network — IAW Phase D.1 (cortex#116).
 *
 * Every peer is a remote principal's stack-NKey identity that this
 * principal's cortex will accept federated traffic from. The triple
 * `{principal_id, stack_id, principal_pubkey}` is the verifiable
 * attribution slot: incoming federated envelopes carry
 * `signed_by[].principal = did:mf:<stack_id>` + a signature that
 * verifies against `principal_pubkey`. Phase D verification wiring
 * lands in D.2/D.3; the schema lands first so principals can declare
 * their federation topology before the verification path is live.
 *
 * R2.G vocabulary migration (cortex#436) — v4.0.0 BREAKING CUT. The
 * canonical (and only) peer-identity keys are `principal_id` /
 * `principal_pubkey`. The legacy `operator_id` / `operator_pubkey`
 * aliases that were accepted during the transition release are gone: a
 * peer block declaring either is now rejected as an unknown key (strict
 * object), the same as any other typo. Consistent with the R2.I
 * cloud-block breaking cut in `config.ts`.
 */
export const PolicyFederatedPeerSchema = z.object({
  /**
   * Peer principal id — same letter-prefix grammar as `PrincipalConfigSchema.id`.
   * Distinct from the principal's local id; the local principal's id
   * doesn't appear in `federated.networks[].peers[]` (the local
   * principal IS the consumer of the peer list).
   */
  principal_id: z.string().regex(
    LETTER_PREFIX_ID_REGEX,
    "peer.principal_id must match the principal id grammar (lowercase alphanumeric + hyphen, starting with a letter)",
  ),
  /**
   * Peer stack id in `{principal_id}/{stack_id}` form — same shape as
   * `PolicyPrincipalSchema.home_stack`. The `principal_id` prefix MUST
   * match the sibling `principal_id` field (cross-validated below);
   * the redundancy is deliberate so principals can read the file and
   * see "yes, this is jcfischer's sage-host stack" without splitting
   * the identity across fields.
   */
  stack_id: z.string().regex(
    /^[a-z][a-z0-9_-]*\/[a-z][a-z0-9_-]*$/,
    "peer.stack_id must match {principal_id}/{stack_id} format",
  ),
  /**
   * Peer principal's NKey public key — same 56-char U-prefixed base32
   * grammar as every other NKey on the schema (StackConfigSchema,
   * PolicyPrincipalSchema).
   *
   * S2 (Network Join Control Plane, #736, DD-5) — now OPTIONAL. A peer
   * may declare just `principal_id` + `stack_id` and leave the pubkey to
   * be **registry-resolved** at config-load by the resolver
   * (`src/common/registry/resolve-federated-peers.ts`): it fetches the
   * peer's pubkey from the registry-signed roster, re-encodes it to nkey-U
   * (DD-8), and fills this field. Hand-pinning stays as the offline
   * fallback (DD-5) — a hand-pinned peer survives a registry outage (DD-10).
   * When BOTH a hand-pin AND a registry-resolved key exist and they DIFFER,
   * the resolver fails that peer closed (DD-11), dropping the peer from
   * `peers[]` so the membership gate (`evaluateFederationGate` /
   * `resolveSourceNetwork`, which key on `peers[].principal_id` membership)
   * denies its federated traffic as `unknown_network`.
   *
   * WIRING STATUS (S4 — WIRED): the resolver is now invoked on the boot path.
   * `startCortex` calls `resolveBootFederatedPeers`
   * (`src/common/registry/resolve-federated-peers-boot.ts`) BEFORE any consumer
   * reads `policy.federated.networks[]`, and threads the resolved set (a fresh
   * local view; the caller's `options` is NOT mutated) to every consumer.
   *
   * WHAT IS ENFORCED (PR #818 review MAJOR-2 — scope honestly): the load-bearing
   * security property is the fail-closed DROP. A pubkey-less peer that cannot be
   * resolved (DD-5 `unresolved`) and a hand-pin that disagrees with the roster
   * (DD-11 `pin_mismatch`, now cross-checked even for fully hand-pinned networks
   * per MAJOR-1) are REMOVED from `peers[]`; the `principal_id`-keyed gate then
   * denies them as `unknown_network`. The pubkey VALUE filled into THIS field is
   * currently informational and is NOT yet read for admission — the gate +
   * LinkPool key on `principal_id`, and the crypto-verify path resolves peer
   * pubkeys from the registry on-demand (`MultiPrincipalIdentityRegistry`), not
   * from this field. Wiring the resolved/pinned key into the verify path so this
   * field becomes the trust anchor is a tracked follow-up (see the PR #818 body).
   */
  principal_pubkey: z.string().regex(
    NKEY_PUBKEY_REGEX,
    "peer.principal_pubkey must be a base32 NKey public key (U-prefixed, 56 chars total)",
  ).optional(),
}).strict();

export type PolicyFederatedPeer = z.infer<typeof PolicyFederatedPeerSchema>;

/**
 * NATS subject pattern with `*` / `>` wildcards. Used for
 * `accept_subjects[]` and `deny_subjects[]` lists on a federated
 * network. Format: dotted lowercase-alphanumeric segments,
 * optional `*` (single-segment wildcard) or `>` (trailing
 * multi-segment wildcard, only as the final segment).
 *
 * Conservative grammar — matches what cortex actually produces +
 * what the surface-router's `adapterMatches()` will gate against
 * in D.2. Principals can always relax via additional patterns
 * rather than building a regex string.
 *
 * **Bare `>` is intentionally rejected** (Echo cortex#223 round 1).
 * A naked top-level wildcard on `accept_subjects[]` would defeat
 * the purpose of a federation accept-list; the maximal valid
 * accept pattern is `federated.{network_id}.>`. The cross-validation
 * below enforces the `federated.{network_id}.` prefix on every
 * entry — this regex covers only the grammar of the trailing
 * portion.
 */
const NATS_SUBJECT_PATTERN_RE = /^([a-z][a-z0-9_-]*|\*)(\.([a-z][a-z0-9_-]*|\*))*(\.>)?$/;

/**
 * Per-network leaf-node connection — IAW Phase F-3a (cortex#657),
 * Option B from `docs/design-multi-network.md` §2 (OD-F3-1, RATIFIED).
 *
 * A network may declare its own dedicated NATS leaf connection inline.
 * This is a **subset** of the top-level `NatsConfigSchema` shape
 * (`cortex-config.ts:870`) — only the connection-shaping fields, mirrored
 * 1:1: `{ url, credsPath?, name? }`. Deliberately dropped vs the top-level
 * schema:
 *
 *   - `subjects` — a per-network link's subscribe set derives from the
 *     network's `accept_subjects`, not a standalone subjects list.
 *   - `token` — bearer-token auth is discouraged for federated leaves
 *     (creds-file auth is the path); add as a follow-up if a deployment
 *     genuinely needs it.
 *   - `identity` / `accountSigningKeyPath` — one stack identity signs
 *     every link in F-3 (per-link signing keys are deferred — design §3.5).
 *
 * **Back-compat:** the field is OPTIONAL on the network. When absent, the
 * network has no dedicated leaf and rides the primary link (`config.nats`)
 * — exactly today's Phase D "one leaf at a time" behaviour. Zero
 * per-network `nats:` blocks ⇒ today's single-link runtime, byte-for-byte.
 *
 * The LinkPool that consumes this lands in F-3b (cortex#658); F-3a is the
 * schema + the `leaf_node`-consistency cross-validator only.
 */
export const PolicyFederatedNetworkNatsSchema = z.object({
  /**
   * Leaf-node connection URL. Same grammar as `NatsConfigSchema.url`:
   * MUST start with `nats://` or `tls://`. Mirrored verbatim so the
   * loader and `NatsLink.connect` treat a per-network URL identically
   * to the primary one.
   */
  url: z.string().min(1).refine(
    (s) => s.startsWith("nats://") || s.startsWith("tls://"),
    { message: "network.nats.url must start with nats:// or tls://" },
  ),
  /**
   * Connection name surfaced on the leaf server's varz endpoint.
   * Defaults to `cortex` (same default as `NatsConfigSchema.name`) so a
   * per-network leaf is identifiable when set, and harmless when omitted.
   */
  name: z.string().default("cortex"),
  /**
   * Path to a NATS user `.creds` file for this leaf's connect-time auth.
   * Same semantics as `NatsConfigSchema.credsPath`: leading `~/` expands
   * to `$HOME`; chmod-600 enforcement + file read happen in the
   * `NatsLink` loader, not at schema time. Optional — a leaf may be
   * anonymous in a test rig.
   */
  credsPath: z.string().optional(),
}).strict();

export type PolicyFederatedNetworkNats = z.infer<typeof PolicyFederatedNetworkNatsSchema>;

/**
 * P3 (cortex#1088, design-roster-driven-federation-wiring §7 OQ1) — the OPTIONAL
 * per-network opt-in for the runtime federation roster reconciler.
 *
 * The reconciler continuously resolves a network's registry roster and applies
 * the derived federation policy (peers[] + accept_subjects = OWN ∪ peer
 * subtrees) to the LIVE policy, so a peer that joins a shared network AFTER the
 * local stack joined renders on the Network view within one reconcile interval —
 * WITHOUT a manual `cortex network join`.
 *
 * **OQ1 — per-network, default OFF.** Enabling the reconciler is a conscious
 * per-network choice (mirroring `policy.federated.networks[]` itself): a stack
 * may auto-wire `metafactory` but NOT `community`. Absence of this block ⇒
 * reconcile disabled for the network — byte-identical to pre-P3 behaviour (the
 * accept-list is whatever the last `network join` wrote and never moves at
 * runtime). This is the prevent-side complement to the trust posture: the
 * reconciler ONLY widens *presence* acceptance to roster-named peers; it never
 * bypasses the chain-verify gate (design §5) and never opens an interior
 * subtree.
 */
export const PolicyFederatedReconcileSchema = z.object({
  /**
   * Master switch — `true` opts THIS network into continuous reconcile. Default
   * `false`: a network with no `reconcile:` block (or `enabled: false`) is never
   * touched by the reconciler. The opt-in is deliberate; auto-widening an
   * accept-list at runtime is a trust-sensitive action a principal must elect.
   */
  enabled: z.boolean().default(false),
  /**
   * Refresh interval (ms) for the cortex-owned self-poll (OQ3). The reconciler
   * re-resolves the roster and re-applies the derived policy every
   * `interval_ms`. Floored at 5s to avoid hammering the registry; defaults to
   * 60s — the same order as the cockpit refresh + presence heartbeat cadence.
   * The self-poll is the SIGNAL-OPTIONAL baseline: it works with signal not
   * installed; piggybacking signal's `roster_snapshot` cadence is an additive
   * follow-up (P4), never a prerequisite (design §4).
   */
  interval_ms: z.number().int().min(5000).default(60000),
}).strict();

export type PolicyFederatedReconcile = z.infer<typeof PolicyFederatedReconcileSchema>;

/**
 * A single federation network — IAW Phase D.1 (cortex#116).
 *
 * Networks are the unit of federation policy in cortex per Q4
 * lock-in: a cortex instance participates in N networks; each
 * network has its own peer roster, accept/deny lists, and hop
 * budget. Multi-link transport (one MyelinRuntime per network)
 * lands in Phase E; Phase D operates one network's leaf-node at a
 * time, named via `leaf_node`.
 *
 * IAW Phase F-3a (cortex#657) the schema extends with an OPTIONAL
 * per-network `nats:` block (Option B, `docs/design-multi-network.md`
 * §2) — when present, the network has its own dedicated leaf
 * connection; when absent, it rides the primary link (today's
 * behaviour). The `leaf_node` name is the de-dup / pool key: two
 * networks sharing a `leaf_node` share one physical link and so MUST
 * declare consistent `nats:` blocks (cross-validated below).
 */
export const PolicyFederatedNetworkSchema = z.object({
  /**
   * Network id — same letter-prefix grammar as principal/role ids.
   * Appears in NATS subject prefixes
   * (`federated.{network_id}.<...>`); kept short and
   * dash-separated for readability on the wire.
   */
  id: z.string().regex(
    LETTER_PREFIX_ID_REGEX,
    "network id must be lowercase alphanumeric + hyphen, starting with a letter (e.g. 'research-collab')",
  ),
  /**
   * Reference to a named NATS leaf-node connection. In Phase D only
   * one leaf-node is operable concurrently; the `leaf_node` field
   * exists for forward compat with Phase E's multi-link
   * MyelinRuntime. Field grammar matches the agent/network id
   * pattern (letter-prefix lowercase alphanumeric + hyphen).
   */
  leaf_node: z.string().regex(
    LETTER_PREFIX_ID_REGEX,
    "network.leaf_node must match the connection id grammar (lowercase alphanumeric + hyphen, starting with a letter)",
  ),
  /**
   * Peer principals reachable on this network. Each entry declares
   * one peer stack's NKey identity. The list is the trust closure
   * for the network: a `signed_by[].principal` not in this list
   * fails verification on the inbound side.
   */
  peers: z.array(PolicyFederatedPeerSchema).default([]),
  /**
   * Accept-list of NATS subject patterns. An inbound `federated.*`
   * envelope is dispatched only if its subject matches at least one
   * entry here (and no entry in `deny_subjects[]`). Empty means
   * "accept nothing" — principals must explicitly enumerate accepted
   * subject patterns. D.2 wires the surface-router gate.
   */
  accept_subjects: z.array(
    z.string().regex(
      NATS_SUBJECT_PATTERN_RE,
      "accept_subjects[] entries must be NATS subject patterns (dotted lowercase + optional * / > wildcards)",
    ),
  ).default([]),
  /**
   * Deny-list of NATS subject patterns. A match here overrides
   * `accept_subjects[]` and rejects the inbound envelope with
   * `peer_deny_list` (D.2 audit). Useful for "accept all
   * code-review.* except *.private.*" patterns.
   */
  deny_subjects: z.array(
    z.string().regex(
      NATS_SUBJECT_PATTERN_RE,
      "deny_subjects[] entries must be NATS subject patterns (dotted lowercase + optional * / > wildcards)",
    ),
  ).default([]),
  /**
   * Capability ids this stack announces on the network. Mirrors the
   * Phase A.6 capability registry — the network publishes these on
   * `system.capability.announced.<network_id>` so peers can route
   * tasks by capability without having to know each principal's
   * agent inventory. Empty = "announce nothing" (a silent
   * participant — consumes but doesn't offer work).
   */
  announce_capabilities: z.array(
    z.string().regex(
      /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/,
      "announce_capabilities[] entries must follow the <domain>.<entity> capability id grammar (e.g. 'code-review.typescript')",
    ),
  ).default([]),
  /**
   * Maximum chain length on inbound envelopes. `signed_by[].length`
   * over this value rejects with `max_hop_exceeded` (D.2.3). Zero
   * means "no hops" — accept only directly-signed envelopes, no
   * relay. Hop budgets bound the federation graph and prevent
   * unbounded forwarding loops.
   *
   * **No default — required field.** Every other list-shaped field
   * on this schema defaults to `[]`, but `max_hop` is deliberately
   * not defaulted: a hop budget MUST be a conscious principal
   * choice. A silent `.default(0)` would let a typoed `max_hop:`
   * line pass parse with the most-restrictive setting and confuse
   * principals wondering why federated traffic stopped arriving;
   * a missing line should fail loudly at config-load instead.
   * Echo cortex#223 round 2.
   */
  max_hop: z.number().int().min(0),
  /**
   * IAW Phase F-3a (cortex#657) — OPTIONAL inline leaf-node connection
   * (Option B, `docs/design-multi-network.md` §2). When present, this
   * network rides its own dedicated NATS leaf; when absent, it rides the
   * primary link (`config.nats`) — today's Phase D behaviour, byte-for-byte.
   *
   * The `leaf_node` field above is the pool key: two networks declaring
   * the same `leaf_node` share one physical link, so their `nats:` blocks
   * MUST be consistent — at most one declares the block and the rest omit
   * it, or every declaration is byte-identical. Conflicting `nats:` under
   * a shared `leaf_node` fails load loudly (cross-validated in
   * `PolicySchema.superRefine`).
   */
  nats: PolicyFederatedNetworkNatsSchema.optional(),
  /**
   * P3 (cortex#1088, design §7 OQ1) — OPTIONAL per-network reconcile opt-in.
   * When present + `enabled: true`, the runtime federation roster reconciler
   * continuously re-resolves this network's roster and applies the derived
   * federation policy (peers + accept_subjects) to the LIVE gate, so a
   * later-joining peer is admitted without a manual `network join`. Absent ⇒
   * reconcile OFF (default), byte-identical to pre-P3 behaviour.
   */
  reconcile: PolicyFederatedReconcileSchema.optional(),
  /**
   * M3 (cortex#1241, ADR-0019) — per-network payload-encryption posture.
   * Encryption is a property of the NETWORK (one admin flag), not a per-member
   * chore (plug-and-play, zero per-principal key handling). Default `off`.
   *
   *   - `off`      — never seal (today's behaviour; warn when federating).
   *   - `enabled`  — seal ALL federated.* payloads (Direct/Delegate/Offer) with
   *                  the network key `K`; ACCEPT BOTH cleartext-but-signed and
   *                  sealed inbound (the transition window — never breaks an
   *                  in-flight peer).
   *   - `required` — seal all outbound; REJECT inbound cleartext federated
   *                  payloads (flip here once every member confirms sealing).
   *
   * The key `K` itself is NOT this flag — see `payload_key` below.
   */
  encryption: z.enum(["off", "enabled", "required"]).optional(),
  /**
   * M3 (cortex#1241, ADR-0019 §5) — the per-network symmetric AEAD key `K`,
   * base64 (standard alphabet), decoding to exactly 32 bytes. EVERY admitted
   * member of the network holds the same `K`; sealing/unsealing is transparent
   * in the publish/receive path.
   *
   * **PR5b populates this over the admission/seal channel** (the same pipe that
   * delivers the per-member leaf secret, sealed-to-pubkey). M3 only CONSUMES it:
   * this is the clean config field PR5b writes and the runtime reads. Until PR5b
   * lands it may be staged manually for testing; in production no principal key
   * handling is required (ADR-0019 plug-and-play lock).
   *
   * When `encryption` is `enabled`/`required` but this is ABSENT, the runtime
   * emits a loud-but-not-fatal warning and publishes cleartext (it cannot seal
   * without `K`) — federation stays up, but "federating in the clear" is visible.
   */
  payload_key: z
    .string()
    .refine(
      (s) => {
        try {
          return Buffer.from(s, "base64").length === 32;
        } catch {
          return false;
        }
      },
      "payload_key must be base64 decoding to exactly 32 bytes (a 256-bit AEAD key)",
    )
    .optional(),
  /**
   * M3 — OPTIONAL key id (rotation epoch) for `payload_key`, stamped into the
   * sealed envelope's `extensions.enc.kid` so a member selects the right `K`
   * (current, or a grace-window previous) on open. Defaults to `<network-id>/k1`
   * when omitted. PR5b bumps this on each network-key rotation.
   */
  payload_key_id: z.string().optional(),
  /**
   * cortex#1598 (epic #1595 slice 2) — the hub's federation account (UPPER_SNAKE
   * nsc account) that an OPERATOR-MODE admit mints scoped per-member users under
   * (`arc nats add-federated-user … --account <this>`). Only meaningful on the
   * hub owner's machine (where the nsc store lives) and only for networks that
   * attest `hub_mode: operator`. The `--hub-fed-account` flag overrides it.
   * Absent ⇒ operator-mode admit refuses until it is provided.
   */
  hub_fed_account: z.string().optional(),
  /**
   * cortex#1598 — the hub owner's OWN declaration of this network's hub mode, the
   * RELIABLE local source the admit-side guards read when the verified-descriptor
   * cache has no entry (the hub owner runs `network create`, not `join`, so they
   * may have no cached descriptor for their own network — reading only the cache
   * would silently degrade an operator network to the PSK/hub-write path and
   * crash the operator hub, cortex#794). The verified descriptor still wins when
   * present; this is the hub-owner's local fallback. Mirrors the registry
   * attestation (`hub_mode` on the signed NetworkDescriptor).
   */
  hub_mode: z.enum(["operator", "simple"]).optional(),
  /** cortex#1598 — the hub owner's local resolver-mode declaration (see `hub_mode`). */
  resolver_mode: z.enum(["nats", "memory"]).optional(),
});

export type PolicyFederatedNetwork = z.infer<typeof PolicyFederatedNetworkSchema>;

/**
 * IAW Phase D.4.3 — optional `policy.federated.registry` block.
 *
 * Declares the cortex-network-registry endpoint the principal wants
 * cortex to consult for peer-pubkey resolution. When present, the
 * `RegistryClient` (in `src/common/registry/`) is instantiated at
 * boot and consults `{url}/principals/{id}` on a refresh schedule
 * to populate an in-memory cache of verified peer pubkeys.
 *
 * The trust anchor is the registry's own Ed25519 pubkey:
 *
 *   - If `pubkey` is set, cortex pins it from config and refuses
 *     any assertion whose `registry` field disagrees.
 *   - If `pubkey` is absent, cortex performs Trust-On-First-Use
 *     (TOFU) at boot via `GET /registry/pubkey` and pins whatever
 *     comes back. This is the documented Phase-B caveat: the TOFU
 *     window is exactly the first boot against an unknown registry,
 *     and principals preferring zero-TOFU should populate `pubkey`
 *     out-of-band before first run.
 *
 * Absence of the block is the default — cortex runs without a
 * registry client and the federation roster is whatever lives
 * statically in `policy.federated.networks[].peers[]`. The block
 * is fully additive; existing configs are unaffected.
 */
export const PolicyFederatedRegistrySchema = z.object({
  /**
   * Registry base URL. Trailing slashes are tolerated but the client
   * normalises before joining endpoint paths. Must be `https://` in
   * production; `http://` is accepted so test rigs can run against a
   * local in-process Hono app without TLS.
   */
  url: z.url("registry.url must be a valid URL"),
  /**
   * Optional pinned registry pubkey (base64-encoded Ed25519, 32 raw
   * bytes before encoding). When set, the client refuses any
   * assertion whose `registry` field does not match this value. When
   * absent, TOFU at boot — the first `/registry/pubkey` response is
   * pinned for the lifetime of the process. Principals wanting a
   * persistent pin across restarts must paste it here.
   *
   * Grammar matches the registry service's `PrincipalRecord.principal_pubkey`
   * shape (base64 of 32 raw bytes → 44 chars including `=` padding).
   * Validated softly (length + base64 alphabet) — strict 32-byte
   * decoding happens at the client during initial fetch.
   */
  pubkey: z.string().regex(
    /^[A-Za-z0-9+/]{43}=$/,
    "registry.pubkey must be base64-encoded Ed25519 (44 chars including padding)",
  ).optional(),
});

export type PolicyFederatedRegistry = z.infer<typeof PolicyFederatedRegistrySchema>;

/**
 * `policy.federated` block — IAW Phase D.1 (cortex#116). Optional
 * on cortex.yaml; absence means "no federation declared" and the
 * surface-router treats inbound `federated.*` envelopes as
 * unrecognised (rejected at the validator layer). When present,
 * carries the principal's network roster.
 *
 * IAW Phase D.4.3 extends with the optional `registry` sub-block —
 * see `PolicyFederatedRegistrySchema` for the trust-anchor model.
 */
export const PolicyFederatedSchema = z.object({
  networks: z.array(PolicyFederatedNetworkSchema).default([]),
  registry: PolicyFederatedRegistrySchema.optional(),
  /**
   * FS-1 (cortex#1825, design-federation-simplification §3 D-1 Rider R2) —
   * per-stack federated-presence visibility. Default `"visible"`: an admitted
   * member's agent presence is dual-emitted onto `federated.{principal}.{stack}.
   * agent.*` so co-members fold it (presence-by-membership). Setting `"hidden"`
   * is the day-one opt-out: the stack is still admitted for DISPATCH but
   * WITHHOLDS its presence broadcast — it never publishes the federated presence
   * copy, so no co-member can fold it. This is enforced at the SOURCE (the
   * producer's `federate` flag), not as a subscriber-side UI filter — a hidden
   * member is truly absent from co-members' Network view. A network-less stack
   * federates nothing regardless, so this key only bites once ≥1 network is
   * joined.
   *
   * OPTIONAL (not `.default`): absence is treated as `"visible"` at the consumer
   * (`presence !== "hidden"`), so existing configs + literals need no `presence`
   * key and keep byte-identical behaviour. Only an explicit `"hidden"` opts out.
   */
  presence: z.enum(["visible", "hidden"]).optional(),
});

export type PolicyFederated = z.infer<typeof PolicyFederatedSchema>;

/**
 * `policy.public` block — IAW S5 (Network Join Control Plane, #739, spec F5) —
 * the **public scope opt-in** (the open square of the Internet of Agentic Work).
 *
 * The `public` scope (CONTEXT.md §Scope) is unrestricted and carries NO
 * principal/stack segment: subjects are `public.{domain}.{entity}.{action}`,
 * NOT `public.{principal}.{stack}.…`. A stack opts in explicitly with
 * `cortex network join public`, which writes this block.
 *
 * ## Safe-by-default (OQ1 — the deferred abuse story)
 *
 * Spec OQ1 leaves the public-scope abuse model OPEN: anonymous offer/claim on
 * `public.>` needs a spam/abuse story before it can be enabled beyond an
 * allowlist. So this block is **deny-by-default** on the INBOUND side:
 *
 *   - `enabled: false` (the default) — the surface-router drops ALL inbound
 *     `public.*` traffic. Opting into the public scope to ANNOUNCE/DISCOVER
 *     capabilities (the registry control-plane side) does not by itself open
 *     the local bus to public senders.
 *   - `enabled: true` + `allow_principals: []` — still drops every inbound
 *     public sender. An empty allowlist is "trust nobody on public", NOT
 *     "trust everybody". A non-allowlisted public sender is NEVER auto-trusted.
 *   - `enabled: true` + `allow_principals: ["jc", …]` — admits inbound public
 *     traffic ONLY from those signing principals. This is the allowlist gate.
 *
 * There is deliberately NO `open_claim`/`anonymous` flag: open anonymous claim
 * on `public.>` is OUT OF SCOPE for S5 and is a later decision on the security
 * ramp (DD-7), gated on the OQ1 abuse story. Until then the allowlist is the
 * only way to admit a public sender.
 *
 * The block is fully additive — absence means "not opted into public scope"
 * and the gate drops inbound `public.*` exactly as `enabled: false` does.
 */
export const PolicyPublicSchema = z.object({
  /**
   * Opt-in switch for the public scope. `false` (default) → inbound `public.*`
   * is dropped by the surface-router; announcing/discovering capabilities via
   * the registry is unaffected (that is a control-plane action, not a wire
   * trust grant). `true` → inbound public traffic is admitted, but ONLY from
   * `allow_principals[]` (still deny-by-default when that list is empty).
   */
  enabled: z.boolean().default(false),
  /**
   * Allowlist of public-scope sender principal ids. An inbound `public.*`
   * envelope is admitted only when its SOURCE principal
   * (`principalFromEnvelope`) is in this list. Empty = "trust nobody on
   * public" (the safe default — a non-allowlisted sender is NOT auto-trusted).
   * This is the OQ1 safe gate: open anonymous claim is deferred to the
   * security ramp.
   */
  allow_principals: z.array(
    z.string().regex(
      LETTER_PREFIX_ID_REGEX,
      "public.allow_principals[] entries must match the principal id grammar (lowercase alphanumeric + hyphen, starting with a letter)",
    ),
  ).default([]),
  /**
   * Capability ids this stack announces to the registry's PUBLIC capability
   * index (the `/capabilities` search surface) when joined to the public
   * scope. Distinct from `policy.federated.networks[].announce_capabilities`
   * (which scopes announcements to a named network) — public announcements are
   * unrestricted-discovery. Empty = "discoverable presence with no advertised
   * capabilities". Same `<domain>.<entity>` grammar as the federated list.
   */
  announce_capabilities: z.array(
    z.string().regex(
      /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/,
      "announce_capabilities[] entries must follow the <domain>.<entity> capability id grammar (e.g. 'code-review.typescript')",
    ),
  ).default([]),
}).strict();

export type PolicyPublic = z.infer<typeof PolicyPublicSchema>;

export const PolicySchema = z.object({
  principals: z.array(PolicyPrincipalSchema).default([]),
  roles: z.array(PolicyRoleSchema).default([]),
  federated: PolicyFederatedSchema.optional(),
  public: PolicyPublicSchema.optional(),
  /**
   * CO-1 (epic cortex#939) — the capability **offering** policy block: the
   * provider-side `(capability, offer-scope, accept-policy)` triples that
   * elevate a flat `runtime.capabilities[]` tag into *exposed work* (design
   * `docs/design-capability-offering.md` §2/§9, ADR-0008 DD-CO-1).
   *
   * **Per-stack runtime config (DD-CO-7, ADR-0009).** Offerings live
   * self-contained on the stack layer; the boot composer never composes a
   * shared `offerings/` layer — each stack fully describes what *it* exposes.
   *
   * **Default-defaulted ⇒ byte-identical boot (the CO-1 contract).** OPTIONAL
   * and fully-defaulted: absent ⇒ `undefined` ⇒ every capability resolves `local`-only
   * via `resolveOffering` (`./offering.ts`) — exactly today's behaviour. No
   * consumer wiring reads this in CO-1 (that's CO-2); no federation-config
   * generation (CO-3). This is the source-of-truth shape those slices project.
   *
   * The structural per-entry schema is `OfferingSchema`; the cross-offering
   * coherence rules (no-duplicate-capability, federated-requires-naming,
   * scope↔accept agreement) run in `superRefineOfferings` (invoked in the
   * superRefine below). The "offered capability must EXIST in the stack's
   * declared capabilities" cross-block check lives on `CortexConfigSchema`
   * (where `capabilities[]` + `agents[]` are in scope).
   *
   * **`.optional()`, not `.default([])`** — mirrors the sibling widening blocks
   * `federated` / `public`, which are also `.optional()`: an absent `offerings`
   * is the default-deny baseline (every capability resolves `local`-only via
   * `resolveOffering`, which treats `undefined` exactly like `[]`), so a
   * `Policy`-typed literal need not name it. The resolver — not a schema
   * default — is the single source of the default-deny semantics.
   */
  offerings: z.array(OfferingSchema).optional(),
  /**
   * R26 P1 (cortex#1371) — the substrate ADMISSION block: KV-arbitrated rate
   * limiting at the spawn gate (design `docs/design-substrate-rate-limiting.md`
   * §4.1; myelin `specs/admission.md`). Tier 1 (`stack`) is the global spawn
   * ceiling; tier 2 resolves `principals[id]` > `roles` (most permissive) >
   * `defaults`, field by field; `anonymous` is the open-onboarding floor,
   * clamped to the built-in 2/min · 1-in-flight ceiling.
   *
   * **`.optional()`, deliberately no default** — mirrors `federated`/`public`/
   * `offerings`: an ABSENT block means the AdmissionGate is never constructed
   * and behaviour is byte-identical to a pre-R26 build (the CO-4
   * provably-inert-until-configured rule, `gate-floor.ts:29-37`). Cross-refs
   * (role keys, principal ids) are checked in the superRefine below.
   */
  admission: AdmissionPolicySchema.optional(),
  /**
   * EBH-6b (cortex#2380) — posture-VISIBILITY for the consumer-side
   * sovereignty gate (`evaluateSovereignty`, `src/bus/sovereignty-gate.ts`).
   * `enforce: true` threads to the `sovereigntyEnforce` constructor option on
   * BOTH `ReviewConsumer` (`src/bus/review-consumer.ts`) and `BrainConsumer`
   * (`src/bus/brain-consumer.ts`) — before this field, that option was
   * reachable ONLY from a test constructor arg, so no config edit could ever
   * turn it on (the gap the EBH-6 investigation found,
   * `docs/security/ebh-6-posture-findings.md` §F3).
   *
   * **`.optional()`, deliberately no default** — mirrors `federated`/`public`/
   * `offerings`/`admission`: an absent block resolves to `enforce: false` at
   * the read site (`resolvedPolicy?.sovereignty?.enforce ?? false` in
   * `cortex.ts`), byte-identical to today's constructor-only-false posture.
   *
   * **This is a posture-VISIBILITY change, not a posture flip.** The decision
   * core (`evaluateSovereignty`) is sound and fail-closed; the gap this field
   * closes is purely "no config key could reach the flag." Setting
   * `enforce: true` in a stack's own `policy:` block is a deliberate
   * principal decision — no default, template, or example ships it on. Do
   * NOT flip it without the model-class↔signing-identity binding (#2117,
   * PR #2201, open/CI-red as of EBH-6): until that lands, an agent's
   * `runtime.modelClass` is self-declared and spoofable, so `enforce: true`
   * denies less than a principal reading "enforce" would expect.
   */
  sovereignty: z.object({
    enforce: z.boolean().default(false),
  }).optional(),
  // v2.0.0 cutover (cortex#297) — `parallel_mode_enabled` retired with
  // the parallel-mode plumbing in adapters. PolicyEngine is the sole
  // authorisation gate; legacy role-resolver is gone.
}).superRefine((policy, ctx) => {
  // Per-offender path emission so a YAML-aware loader can render
  // the error inline at the bad token (Echo cortex#219 round 1).
  // Capability-catalog precedent: `superRefine` with batch
  // `ctx.addIssue` per offender at the same nesting depth.

  // Uniqueness — principals[] keyed on `(id, home_stack)` (§15.4,
  // cortex#243a). Federated peers in multi-stack deployments may
  // legitimately register two principals with the same id but
  // different home_stacks — e.g. sage records both
  // `luna@andreas/meta-factory` and `luna@andreas/work`. The pre-
  // cutover key was `id` alone, which rejected that pattern. The
  // tuple key preserves the original intent (no two principals
  // collide within a stack) while permitting cross-stack
  // homonyms.
  const seenPrincipal = new Map<string, number>();
  policy.principals.forEach((p, i) => {
    const key = `${p.id}\u0001${p.home_stack}`;
    const dupAt = seenPrincipal.get(key);
    if (dupAt !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: `principal id "${p.id}" already declared for home_stack "${p.home_stack}" at principals[${dupAt}] — multi-stack peers may share an id only if their home_stack differs`,
        path: ["principals", i, "id"],
      });
    } else {
      seenPrincipal.set(key, i);
    }
  });

  // Uniqueness — `(platform_name, platform_id)` tuple across all
  // principals (§16, cortex#243a). No platform-side identity may
  // be claimed by two principals; that would let the dispatch path
  // resolve an inbound platform message to either of them
  // non-deterministically. Caught at parse time with a per-offender
  // path so principals see the second declaration as the offender.
  // Federation peer principals SHOULD NOT carry platform_ids (see
  // PolicyPrincipalSchema JSDoc); when they do, this rule still
  // applies — the convention is principal-side, the uniqueness
  // rule is schema-side.
  const seenPlatformTuple = new Map<string, { principalIdx: number; principalId: string }>();
  policy.principals.forEach((p, principalIdx) => {
    for (const [platformName, ids] of Object.entries(p.platform_ids)) {
      ids.forEach((platformId, idIdx) => {
        const key = `${platformName}\u0001${platformId}`;
        const prior = seenPlatformTuple.get(key);
        if (prior !== undefined) {
          ctx.addIssue({
            code: "custom",
            message: `platform_ids.${platformName} entry "${platformId}" already claimed by principal "${prior.principalId}" at principals[${prior.principalIdx}] — a platform-side identity may belong to only one principal. Note: federation-peer principals should not carry platform_ids; their identity is asserted via the signed_by chain's stack NKey (see PolicyPrincipalSchema JSDoc + docs/design-policy-cutover.md §16)`,
            path: ["principals", principalIdx, "platform_ids", platformName, idIdx],
          });
        } else {
          seenPlatformTuple.set(key, { principalIdx, principalId: p.id });
        }
      });
    }
  });

  // Uniqueness — roles[].id.
  const seenRole = new Map<string, number>();
  policy.roles.forEach((r, i) => {
    const dupAt = seenRole.get(r.id);
    if (dupAt !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: `role id "${r.id}" already declared at roles[${dupAt}]`,
        path: ["roles", i, "id"],
      });
    } else {
      seenRole.set(r.id, i);
    }
  });

  // Cross-ref: every principal.role[] resolves to a declared role.
  // Batch-emit (not first-failure) so a principal with multiple
  // dangling refs sees all of them on one parse pass.
  const knownRoles = new Set(policy.roles.map((r) => r.id));
  policy.principals.forEach((p, principalIdx) => {
    p.role.forEach((roleId, roleIdx) => {
      if (!knownRoles.has(roleId)) {
        ctx.addIssue({
          code: "custom",
          message: `principal "${p.id}" references undeclared role "${roleId}" — declare it in policy.roles[]`,
          path: ["principals", principalIdx, "role", roleIdx],
        });
      }
    });
  });

  // Cross-ref: every principal.trust[] resolves to a declared principal.
  const knownPrincipals = new Set(policy.principals.map((p) => p.id));
  policy.principals.forEach((p, principalIdx) => {
    p.trust.forEach((peerId, trustIdx) => {
      if (!knownPrincipals.has(peerId)) {
        ctx.addIssue({
          code: "custom",
          message: `principal "${p.id}" trusts undeclared peer "${peerId}" — declare it in policy.principals[]`,
          path: ["principals", principalIdx, "trust", trustIdx],
        });
      }
    });
  });

  // IAW Phase D.1 — federation cross-validation. Same per-offender
  // path pattern as the principal/role rules above; consistent
  // failure shape across the policy block.
  if (policy.federated !== undefined) {
    // Uniqueness — networks[].id.
    const seenNetwork = new Map<string, number>();
    // IAW Phase F-3a (cortex#657) — `leaf_node` is the link-pool de-dup
    // key. Two networks sharing a `leaf_node` name share one physical
    // NATS link, so their inline `nats:` blocks MUST agree on the
    // connection. We remember the FIRST network that declared a `nats:`
    // block for a given `leaf_node` (its index + the block), then assert
    // every later network on the same `leaf_node` either omits `nats:`
    // or declares a byte-identical block. A mismatch is a config error:
    // one leaf cannot be two connections.
    const leafNats = new Map<
      string,
      { networkIdx: number; nats: PolicyFederatedNetworkNats }
    >();
    policy.federated.networks.forEach((n, networkIdx) => {
      const dupAt = seenNetwork.get(n.id);
      if (dupAt !== undefined) {
        ctx.addIssue({
          code: "custom",
          message: `network id "${n.id}" already declared at federated.networks[${dupAt}]`,
          path: ["federated", "networks", networkIdx, "id"],
        });
      } else {
        seenNetwork.set(n.id, networkIdx);
      }

      // Subject-pattern scope cross-validation moved to the top-level
      // `CortexConfigSchema.superRefine` (ADR 0001, supersedes cortex#661).
      //
      // Pre-ADR (cortex#223 round 1) every accept/deny pattern had to begin
      // with `federated.{network.id}.` — the network id on the wire. ADR 0001
      // removes the network from the wire entirely: federated subjects carry
      // `federated.{principal}.{stack}.…` (the RECEIVING stack's own identity,
      // same grammar as `local.*`). The correct scope prefix is therefore
      // `federated.{my-principal}.{my-stack}.`, which depends on the top-level
      // `principal:` + `stack:` blocks the PolicySchema does NOT see. The check
      // lives in `CortexConfigSchema.superRefine` where the full config
      // (principal + stack + policy) is in scope. The typo-guard intent (a
      // pattern like `internal.private.>` must fail at load, not silently in
      // the surface-router gate) is preserved there.

      // IAW Phase F-3a (cortex#657) — `leaf_node` connection consistency.
      // Networks sharing a `leaf_node` share one physical link, so an
      // inline `nats:` block here must not contradict an earlier network's
      // block on the same `leaf_node`. The first declaration wins as the
      // canonical connection; a later mismatched one is the offender. A
      // later network that omits `nats:` (or re-declares an identical one)
      // is fine — it just rides the already-defined link.
      if (n.nats !== undefined) {
        const prior = leafNats.get(n.leaf_node);
        if (prior === undefined) {
          leafNats.set(n.leaf_node, { networkIdx, nats: n.nats });
        } else if (
          prior.nats.url !== n.nats.url ||
          prior.nats.name !== n.nats.name ||
          prior.nats.credsPath !== n.nats.credsPath
        ) {
          ctx.addIssue({
            code: "custom",
            message: `network "${n.id}" declares a nats: block for leaf_node "${n.leaf_node}" that conflicts with the one at federated.networks[${prior.networkIdx}] — networks sharing a leaf_node share one physical link and MUST declare consistent (byte-identical) nats: connections, or omit nats: on all but one`,
            path: ["federated", "networks", networkIdx, "nats"],
          });
        }
      }

      // Per-network peer cross-validation.
      const seenPeerStack = new Map<string, number>();
      const seenPeerPubkey = new Map<string, number>();
      n.peers.forEach((peer, peerIdx) => {
        // stack_id prefix must match principal_id — the two fields
        // are deliberately redundant so the file reads naturally,
        // but they MUST agree. A drift between them would let an
        // principal declare "peer X has stack Y" where Y belongs to
        // a different principal — the surface-router would then
        // accept federated traffic claiming a forged identity.
        const expectedPrefix = `${peer.principal_id}/`;
        if (!peer.stack_id.startsWith(expectedPrefix)) {
          ctx.addIssue({
            code: "custom",
            message: `peer.stack_id "${peer.stack_id}" must start with peer.principal_id "${peer.principal_id}" — got prefix "${peer.stack_id.split("/")[0]}/" instead`,
            path: ["federated", "networks", networkIdx, "peers", peerIdx, "stack_id"],
          });
        }

        // Uniqueness — peer.stack_id within a network. Two
        // declarations of the same stack are principal error; the
        // schema rejects rather than silently dedup.
        const dupStackAt = seenPeerStack.get(peer.stack_id);
        if (dupStackAt !== undefined) {
          ctx.addIssue({
            code: "custom",
            message: `peer.stack_id "${peer.stack_id}" already declared at federated.networks[${networkIdx}].peers[${dupStackAt}]`,
            path: ["federated", "networks", networkIdx, "peers", peerIdx, "stack_id"],
          });
        } else {
          seenPeerStack.set(peer.stack_id, peerIdx);
        }

        // Uniqueness — peer.principal_pubkey within a network. A
        // single pubkey appearing twice signals a copy-paste error
        // (principal pasted the same key into two peer entries with
        // different stack_ids); the schema catches it.
        //
        // S2 (#736, DD-5) — `principal_pubkey` is now optional (registry-
        // resolved peers omit it). An ABSENT pubkey is not a collision, so
        // the uniqueness check only runs on hand-pinned peers. Registry
        // resolution at config-load fills the absent keys later, and the
        // resolver's DD-11 mismatch guard catches the cross-source drift a
        // schema-time check cannot see anyway.
        if (peer.principal_pubkey !== undefined) {
          const dupKeyAt = seenPeerPubkey.get(peer.principal_pubkey);
          if (dupKeyAt !== undefined) {
            ctx.addIssue({
              code: "custom",
              message: `peer.principal_pubkey already declared at federated.networks[${networkIdx}].peers[${dupKeyAt}] (pubkey collision — paste error?)`,
              path: ["federated", "networks", networkIdx, "peers", peerIdx, "principal_pubkey"],
            });
          } else {
            seenPeerPubkey.set(peer.principal_pubkey, peerIdx);
          }
        }
      });
    });
  }

  // R26 P1 (cortex#1371) — admission cross-refs. Same per-offender path
  // pattern as the principal/role rules above: every admission.roles key must
  // be a declared role, every admission.principals[].id a declared principal
  // (and unique within the admission block) — a dangling override would
  // silently never apply, which reads as "limited" while limiting nothing.
  if (policy.admission !== undefined) {
    const knownRoleIds = new Set(policy.roles.map((r) => r.id));
    for (const roleId of Object.keys(policy.admission.roles ?? {})) {
      if (!knownRoleIds.has(roleId)) {
        ctx.addIssue({
          code: "custom",
          message: `admission.roles key "${roleId}" references undeclared role — declare it in policy.roles[]`,
          path: ["admission", "roles", roleId],
        });
      }
    }
    const knownPrincipalIds = new Set(policy.principals.map((p) => p.id));
    const seenAdmissionPrincipal = new Map<string, number>();
    (policy.admission.principals ?? []).forEach((entry, i) => {
      if (!knownPrincipalIds.has(entry.id)) {
        ctx.addIssue({
          code: "custom",
          message: `admission.principals[${i}].id "${entry.id}" references undeclared principal — declare it in policy.principals[]`,
          path: ["admission", "principals", i, "id"],
        });
      }
      const dupAt = seenAdmissionPrincipal.get(entry.id);
      if (dupAt !== undefined) {
        ctx.addIssue({
          code: "custom",
          message: `admission.principals[${i}].id "${entry.id}" already declared at admission.principals[${dupAt}]`,
          path: ["admission", "principals", i, "id"],
        });
      } else {
        seenAdmissionPrincipal.set(entry.id, i);
      }
    });
  }

  // CO-1 (epic cortex#939) — cross-offering coherence. `superRefineOfferings`
  // (`./offering.ts`) returns per-offender issues with paths RELATIVE to the
  // offerings array; we prepend `["offerings", ...]` so the YAML-aware loader
  // renders each inline at the bad token — same per-offender pattern as the
  // principal/role/network rules above. Enforces: no duplicate capability;
  // federated scope requires a named accept (DEFAULT-DENY, ADR-0008 DD-CO-1);
  // public scope requires a {kind:'surface'} accept; accept-kind must agree
  // with the offered scope; a local-only offering carries no accept.
  for (const issue of superRefineOfferings(policy.offerings ?? [])) {
    ctx.addIssue({
      code: "custom",
      message: issue.message,
      path: ["offerings", ...issue.path],
    });
  }
});

export type Policy = z.infer<typeof PolicySchema>;

// =============================================================================
// CortexConfig — the top-level schema
// =============================================================================

/**
 * F-6 — Reflex activation bridge config. A single target→capability mapping:
 * the reflex `target` (opaque Execution Blueprint ref) resolves to the cortex
 * `capability` + `assistant` a re-emitted dispatch is addressed to, and the
 * trusted `prompt` that capability runs. The (untrusted, webhook-controlled)
 * activation payload is appended by the bridge inside a quarantined
 * `<untrusted-content>` fence — it is NEVER interpolated into the prompt text,
 * so a malicious payload cannot become executable prompt instructions.
 */
export const ReflexTargetSchema = z
  .object({
    /** Reflex target ref, e.g. `@jc/notify-discord`. */
    target: z.string().min(1),
    /** Cortex capability the bridge re-emits on, e.g. `notify.discord`. */
    capability: z.string().min(1),
    /** Assistant (agent name) the dispatch is addressed to, e.g. `luna`. */
    assistant: z.string().min(1),
    /**
     * CC-path: trusted task the capability runs — the sole instruction
     * channel. The (untrusted, webhook-controlled) activation payload is
     * appended by the bridge inside a quarantined `<untrusted-content>`
     * fence, NEVER interpolated into this text, so a malicious payload cannot
     * become executable prompt instructions. Mutually exclusive with
     * `handler` — a target is EITHER a CC-prompt dispatch OR a code handler.
     */
    prompt: z.string().min(1).optional(),
    /**
     * Code-path: the capability is fulfilled by an in-process code handler
     * (no Claude session, no prompt). The F-6 bridge invokes it DIRECTLY with
     * the activation payload — no bus re-emit, no `tasks.*` dispatch. Mutually
     * exclusive with `prompt`.
     *
     *  - `discord-webhook` → posts a GitHub-issue summary to a per-repo Discord
     *    webhook (see the top-level `notify.discord` block).
     *  - `process` → the GENERIC config-driven command runner: it runs the
     *    process spec named by the sibling `process:` field (a DATA file in the
     *    processes directory — see `process-runner.ts`). New automated processes
     *    are added as spec files, with NO cortex code change / re-release.
     */
    handler: z.enum(["discord-webhook", "process"]).optional(),
    /**
     * For a `handler: "process"` target: the process spec NAME to run (the
     * basename of `<processes-dir>/<name>.yaml`). TRUSTED (deployment config) —
     * the runner never takes the spec name from the untrusted activation
     * payload. Required iff `handler === "process"`; forbidden otherwise.
     */
    process: z.string().min(1).optional(),
    /**
     * Configurable author trust gate: GitHub author logins the F-6 bridge
     * drops (deterministically, before any dispatch) instead of reviewing.
     * Empty / absent = no gate. Rationale, author-resolution order, and the
     * `@jc/sage-pr-review` use case live in CHANGELOG (Unreleased) + the
     * `matchSkippedAuthor` helper — not duplicated here.
     */
    skip_authors: z.array(z.string().min(1)).optional(),
    /**
     * Review-consumer dispatch. When `true`, the F-6 bridge does NOT address an
     * agent session (`tasks.@{did}.{capability}` + prompt); it emits a
     * `tasks.code-review.<flavor>` REVIEW REQUEST (`{repo, pr}` adapted from the
     * GitHub PR event in the activation payload) so cortex's `engine: sage`
     * ReviewConsumer runs the deterministic sage lens-CLI on the PR. Requires
     * `capability: code-review.<flavor>`; mutually exclusive with `prompt` and
     * `handler` (a review request carries no prompt — sage runs fixed lenses).
     */
    review: z.literal(true).optional(),
  })
  .superRefine((t, ctx) => {
    // Exactly one fulfilment channel: a CC prompt, a code handler, or a
    // review-consumer dispatch.
    const channels =
      Number(t.prompt !== undefined) + Number(t.handler !== undefined) + Number(t.review === true);
    if (channels !== 1) {
      ctx.addIssue({
        code: "custom",
        message:
          "reflex target must set exactly one of `prompt` (CC dispatch), `handler` (code responder), or `review: true` (review-consumer dispatch)",
        path: ["prompt"],
      });
    }
    // A review target routes by the `code-review.<flavor>` subject suffix, so
    // its capability must BE a flavored review capability. The flavor set is the
    // shared leaf `bus/review-flavors.ts` (single source — the bridge's
    // `reviewFlavorOf` validates the same set; adding a flavor edits one file).
    if (t.review === true && reviewFlavorOfCapability(t.capability) === undefined) {
      ctx.addIssue({
        code: "custom",
        message: `a review target (\`review: true\`) requires \`capability: code-review.<flavor>\` (${REVIEW_FLAVORS.join("|")})`,
        path: ["capability"],
      });
    }
    // The generic command runner is selected by `handler: "process"` and routed
    // by `process:` (the spec name). The two travel together: a `process` name
    // without the handler would never run; the handler without a name has
    // nothing to run.
    if (t.handler === "process" && t.process === undefined) {
      ctx.addIssue({
        code: "custom",
        message: 'a `handler: "process"` target requires `process: <spec-name>`',
        path: ["process"],
      });
    }
    if (t.process !== undefined && t.handler !== "process") {
      ctx.addIssue({
        code: "custom",
        message: '`process:` is only valid with `handler: "process"`',
        path: ["process"],
      });
    }
  });

/**
 * F-6 — Reflex activation bridge block. Optional; when `targets` is empty the
 * `ReflexActivationListener` is not mounted (zero behaviour change).
 *
 * The bridge is **same-principal only (v1)**: it consumes the cortex
 * principal's own `local.{principal}.{stack}.reflex.activation.fired` and
 * re-emits under that same principal. There is deliberately NO `principal`
 * override — bridging another principal's `local.` subject onto this stack's
 * `local.` dispatch would violate the principal boundary (CONTEXT.md §Network:
 * `local.` never crosses principals; cross-principal reach is the `federated.`
 * scope, a separate path). Only the reflex `stack` (a within-principal subject
 * segment) is configurable.
 */
export const ReflexActivationConfigSchema = z.object({
  /** Reflex source stack (second subject segment). Defaults to `default`. */
  stack: z.string().min(1).default("default"),
  /** Target→capability mappings. Empty → bridge not mounted. */
  targets: z.array(ReflexTargetSchema).default([]),
});

export type ReflexTarget = z.infer<typeof ReflexTargetSchema>;
export type ReflexActivationConfig = z.infer<typeof ReflexActivationConfigSchema>;

/**
 * One repo → Discord-webhook mapping for the `notify.discord` code capability.
 * The webhook URL embeds the channel + token (`https://discord.com/api/
 * webhooks/{id}/{token}`) — per-repo routing, no bot token. Treat the URL as
 * a secret (it grants post access to that channel).
 */
export const DiscordNotifyTargetSchema = z.object({
  /**
   * GitHub repo full name, e.g. `owner/repo` (matched against the activation
   * payload). The special value `"*"` is a catch-all: any repo with no exact
   * entry routes to this webhook (pair with an org-level GitHub webhook to
   * notify every repo through one channel; an exact entry overrides it).
   */
  repo: z.string().min(1),
  /**
   * Env/secret BINDING NAME holding the Discord webhook URL — never the URL
   * itself. The webhook URL embeds a bearer token (it grants post access to the
   * channel), so it must not live in cortex.yaml; it is resolved from the named
   * env var at boot (symmetric with reflex's `secret_env` for
   * `GITHUB_WEBHOOK_SECRET`). The resolved value is host-validated against the
   * Discord webhook shape before any POST (SSRF guard).
   */
  webhook_url_env: z.string().min(1),
});

/**
 * Top-level `notify:` block — outbound notification routing for code-only
 * capabilities (no Claude session). v1: `discord` repo→webhook map read by the
 * notify.discord code handler, which the F-6 reflex bridge invokes DIRECTLY
 * in-process for a `handler: discord-webhook` target (no bus re-emit).
 * Optional; empty `discord` → no handler registered.
 */
export const NotifyConfigSchema = z.object({
  discord: z.array(DiscordNotifyTargetSchema).default([]),
});

export type DiscordNotifyTarget = z.infer<typeof DiscordNotifyTargetSchema>;
export type NotifyConfig = z.infer<typeof NotifyConfigSchema>;

/**
 * ADR 0001 — the receiving stack's own federated subject scope prefix:
 * `federated.{principal}.{stack}.`. Every
 * `policy.federated.networks[].accept_subjects[]` / `deny_subjects[]` entry MUST
 * begin with this (federated subjects carry `{principal}.{stack}`, the network is
 * never on the wire). Exported so the boot validator's subject-scope superRefine
 * (below) AND imperative callers — notably `network join`'s validate-before-write
 * (cortex#1220) — enforce ONE rule that cannot drift (mirrors
 * `invalidSubscribeSubjectReason` in `nats-subjects.ts`).
 */
export function ownFederatedSubjectScopePrefix(
  principalId: string,
  stackSlug: string,
): string {
  return `federated.${principalId}.${stackSlug}.`;
}

/**
 * True iff `pattern` is within the receiving stack's own federated scope
 * (ADR 0001). The single predicate the boot config validator and `network join`
 * both use, so a subject the join persists can never be one the daemon rejects.
 */
export function isFederatedSubjectInOwnScope(
  pattern: string,
  principalId: string,
  stackSlug: string,
): boolean {
  return pattern.startsWith(ownFederatedSubjectScopePrefix(principalId, stackSlug));
}

/**
 * The cortex deployment configuration. One file per principal
 * (`~/.config/cortex/cortex.yaml`). Loaded at startup; hot-reloaded by
 * `config-watcher.ts` for fields that don't require a restart.
 *
 * Architecture §9 compliance: there is exactly ONE singular block
 * (`principal:` — renamed from the legacy singular block per the
 * vocabulary migration 2026-05 v3.0.0 BREAKING; manifest PR-11), and the agent list is the
 * canonical source. Renderers are top-level peers, not properties of
 * any agent. No `agent:` (singular) — that's the legacy grove-v2 shape
 * and is replaced by the agents[] array.
 */
export const CortexConfigSchema = z.object({
  /** Who is running this cortex instance. */
  principal: PrincipalConfigSchema,
  /**
   * IAW Phase A.5 (refs cortex#113) — optional stack identity. When set,
   * declares `{principal_id}/{stack_id}` for the deployment and the
   * stack-level NKey public key. Unset → `deriveStackId` default-derives
   * `${principal.id}/default` preserving today's identity. The schema
   * lives in `./stack.ts` next to the `deriveStackId` resolver; importing
   * the schema here keeps the cortex.yaml top-level surface contained in
   * one file.
   *
   * Behaviour today: the block parses, the resolver reads it, the boot
   * path logs the derived id. Emit subjects do NOT yet consume the stack
   * segment — that's A.5.5, blocked on myelin#113's namespace extension.
   * Wiring the schema in ahead of the namespace cutover lets principals
   * declare `stack:` in cortex.yaml without breaking their deployment
   * before A.5.5 lands.
   */
  stack: StackConfigSchema.optional(),
  /**
   * IAW Phase A.6 (refs cortex#113) — stack-level capability declarations,
   * per Q2 lock-in (`docs/design-internet-of-agentic-work.md` §5 Q2,
   * 2026-05-13 Andreas). Each entry is a constrained-schema declaration:
   * `id` (dot-separated lowercase), `description` (non-empty), `tags`
   * (taxonomic labels), `provided_by` (≥1 declared agent id), optional
   * `rate` / `cost` envelopes.
   *
   * The block is OPTIONAL and defaults to `[]` — a principal running
   * cortex without any declared capabilities parses cleanly, same as
   * before this block landed. The cross-field invariants below run only
   * when at least one of `agents[].runtime.capabilities[]` or
   * `capabilities[]` is non-empty.
   *
   * Per A.6.3, `agents[].runtime.capabilities[]` stays a string array of
   * capability IDs (no shape change there). The top-level `capabilities[]`
   * is the catalog those IDs reference; the existence check at the
   * document level (refine below) rejects dangling references at config
   * load.
   *
   * Behaviour today: schema-only. No runtime dispatcher consumes the
   * catalog yet — that's a future phase (orchestrator pattern, design §3.6).
   * Wiring the schema in now means principals can declare capabilities
   * before the dispatch path consumes them, and the network registry
   * (Q3) has the deterministic shape it needs when Phase D ships.
   */
  capabilities: z.array(CapabilitySchema).default([]),
  /**
   * Anti-field: the legacy grove-v2 `agent:` (singular) block must not be
   * present in a cortex.yaml. Caught here with an explicit Zod refusal so
   * the principal sees a clear migration error rather than the field being
   * silently stripped by Zod's default unknown-key-strip behaviour. Holly
   * W2 flagged the strip path as a real migration safety gap — principals
   * who hand-edit a partially-translated config get no feedback otherwise.
   *
   * The schema-level error here complements `migrate-config` (MIG-7.2e):
   * the converter produces a cortex.yaml *without* `agent:`; this guard
   * catches the case where a principal pastes a legacy block into a new
   * file or fails to remove it during a hand migration.
   */
  agent: z.never({
    error: () =>
      "legacy `agent:` (singular) field is not supported by CortexConfig — " +
      "use `principal:` + `agents:[]` per architecture §9.1. " +
      "Run `cortex migrate-config <bot.yaml>` (MIG-7.2e) to convert.",
  }).optional(),
  /**
   * Anti-field: the legacy `trustedAgentBots:` block is replaced by the
   * agent-id-keyed `trust:` arrays on each agent (architecture §9.3).
   * Same migration-safety rationale as the `agent:` anti-field above.
   */
  trustedAgentBots: z.never({
    error: () =>
      "legacy `trustedAgentBots:` is not supported — express peer trust via " +
      "`agents[].trust: [<agent-id>, ...]` on each agent (architecture §9.3).",
  }).optional(),

  /**
   * IAW Phase C.2a (refs cortex#115) — top-level policy block. The
   * single principal + role registry that the PolicyEngine consumes.
   * Optional at C.2a (additive); C.2b removes the per-adapter
   * `roles[]` legacy shape and makes `policy:` the authoritative
   * source. Until C.2b lands, both shapes coexist and principals
   * MAY declare `policy:` ahead of the cutover to validate their
   * principal model without waiting on the full schema flip.
   *
   * Behaviour today (C.2a): schema-only. The dispatch-handler still
   * reads per-adapter roles for authorisation; C.3 wires PolicyEngine
   * into the dispatch path. Declaring `policy:` in cortex.yaml is
   * forward-compatible — parses cleanly and is available via the
   * `policyEngineFromConfig` factory for callers that opt in.
   */
  policy: PolicySchema.optional(),

  /**
   * TC-0 (Trust & Confidentiality, #628): unified security posture toggles
   * (`signing` / `encryption.*` / `transport.mtls`), all default OFF, ramping
   * `off → permissive → enforce` independently.
   *
   * Shares `SecurityPostureSchema` with `AgentConfigSchema.security` so the
   * loader's `loadCortexShape` synthesis carries the principal-declared posture
   * straight through to the boot path's `resolveSigningKnobs`. Without this
   * field a `security:` block in cortex.yaml would be silently stripped by
   * Zod's strip-by-default and the resolver would fall back to `off` — a
   * fail-OPEN silent downgrade. The transform guarantees a fully-populated
   * shape even when the block is absent, matching the legacy bot.yaml default.
   */
  security: SecurityPostureSchema,

  /**
   * MC-I1 (ADR-0005): in-process Mission Control + cockpit live-refresh. SHARED
   * with `AgentConfigSchema` via {@link McSchema} / {@link CockpitSchema} so the
   * blocks survive the cortex-shape strip-by-default parse (fix/c-844 — they
   * were silently dropped for every config-split deployment when defined on the
   * legacy schema only). `loadCortexShape` carries them into the synthesized
   * `AgentConfig` (the `merged` passthrough), same as `security`.
   */
  mc: McSchema,
  vigil: VigilSchema,
  ledger: LedgerSchema,
  cockpit: CockpitSchema,

  /**
   * F-11: grove platform-level config (Discord push toggle + dashboard
   * `baseUrl` for deep links). SHARED with `AgentConfigSchema` via
   * {@link GroveSchema} so the block survives the cortex-shape strip-by-default
   * parse (fix/c-844 — it was defined on the legacy schema only, so
   * `config.grove.baseUrl` was always `""`/`undefined` on live config-split
   * stacks and attention-notification deep-links fell back to localhost).
   * `loadCortexShape` carries it into the synthesized `AgentConfig` (the
   * `merged` passthrough), same as `mc`/`cockpit`/`security`.
   */
  grove: GroveSchema,

  /** First-class agents — the canonical list. */
  agents: z.array(AgentSchema).min(1, "at least one agent is required"),

  /**
   * Anti-field: top-level `discord:` arrays are the grove-v2 shape where
   * platform credentials sit as siblings of `agent:`. In cortex they live
   * under `agents[].presence.discord` (architecture §9.1). A typical
   * hand-migration miss is to lift `agents:` into the new file but leave
   * the legacy `discord:[...]` block alongside it — Zod would silently
   * strip it, producing a headless agent (no platform presence) without
   * an obvious migration-error signal. This guard surfaces the
   * mistake at the source (Holly W3 review). Post-cortex#245 headless
   * is a legitimate config, so this guard is the only thing now
   * differentiating "intentional headless" from "stripped legacy
   * discord block."
   */
  discord: z.never({
    error: () =>
      "legacy top-level `discord:` is not supported by CortexConfig — " +
      "move per-instance credentials to `agents[<id>].presence.discord` " +
      "(architecture §9.1). Run `cortex migrate-config <bot.yaml>` (MIG-7.2e) to convert.",
  }).optional(),
  /**
   * Anti-field: same migration-safety rationale as `discord:` above.
   * Legacy `mattermost:[...]` arrays move under `agents[].presence.mattermost`.
   */
  mattermost: z.never({
    error: () =>
      "legacy top-level `mattermost:` is not supported by CortexConfig — " +
      "move per-instance credentials to `agents[<id>].presence.mattermost` " +
      "(architecture §9.1). Run `cortex migrate-config <bot.yaml>` (MIG-7.2e) to convert.",
  }).optional(),

  /** Non-agent-bound surfaces. Optional in v0.1; MIG-1.10 enforces fail-safe rule at load. */
  renderers: z.array(RendererSchema).default([]),

  /** Claude runtime config — shared by all agents' dispatch sessions. */
  claude: ClaudeConfigSchema,

  /**
   * Per-substrate deployment config — keyed by substrate id. Currently carries
   * `configHome`: the config+auth home the runner exports for every session it
   * spawns on that substrate (claude-code → CLAUDE_CONFIG_DIR, codex →
   * CODEX_HOME). Substrate-neutral by construction; the vendor env-var
   * translation lives in common/substrates/config-home.ts. Optional — a
   * deployment declares only the substrates whose home it relocates.
   */
  substrates: SubstratesSchema.optional(),

  /** Attachment handling — shared by all platform presences. */
  attachments: emptyDefault(AttachmentsConfigSchema),

  /** Execution backends — local default, plus optional remotes. */
  execution: emptyDefault(ExecutionConfigSchema),

  /** EBH-2 (cortex#2344) — `SessionSandbox` staged-rollout mode + backend
   *  selection. Default-off; see {@link SandboxConfigSchema} for the full
   *  HARD HOLD rationale (this build enforces nothing regardless of value). */
  sandbox: emptyDefault(SandboxConfigSchema),

  /**
   * API-P0.2 (epic #2055, D6) — model-provider config: `providers` (egress
   * destinations + `env:NAME` secret-reference credentials) + `profiles`
   * (policy-bearing provider/model/class selections). Secret values are
   * resolved at CALL TIME by the harness and never live on this object. See
   * {@link InferenceConfigSchema}. Optional — a stack with no model-provider
   * config omits it and defaults to an empty providers/profiles map.
   */
  inference: InferenceConfigSchema.default({ providers: {}, profiles: {} }),

  /** cortex#1792 (S6, ADR-0024 D3/OQ6/OQ9) — external plugin-bundle loading
   *  gate. Default-off; see {@link PluginsConfigSchema} for the full
   *  rationale + the first-party-renderer exemption. */
  plugins: emptyDefault(PluginsConfigSchema),

  /** GitHub webhook ingestion (the taps side). */
  github: emptyDefault(GithubConfigSchema),

  /** Filesystem paths used by the runner + taps. */
  paths: emptyDefault(PathsConfigSchema),

  /** Directory containing per-network YAML files (G-500). */
  networksDir: z.string().default("./networks"),

  /** Loaded network configurations (populated by config-loader). */
  networks: z.array(NetworkFileSchema).default([]),

  /** NATS / myelin subscriber configuration. Optional — bot stays installable without NATS. */
  nats: NatsConfigSchema.optional(),

  /** Application-level bus provisioning knobs. Optional; defaults are production-safe. */
  bus: emptyDefault(BusConfigSchema),

  /** F-6 — reflex activation bridge. Optional; empty `targets` → not mounted. */
  reflex_activation: emptyDefault(ReflexActivationConfigSchema),

  /** Outbound notification routing for code-only capabilities (notify.discord). */
  notify: emptyDefault(NotifyConfigSchema),
}).refine(
  (config) => {
    const ids = config.agents.map((a) => a.id);
    return new Set(ids).size === ids.length;
  },
  { message: "agent ids must be unique", path: ["agents"] },
)
  // IAW Phase A.6.3 — capability catalog invariants.
  //
  // Three document-level cross-field checks, each with a pointed error
  // message so a principal hitting one knows exactly which key to fix:
  //
  //   1. Top-level capability ids are unique. Two entries with the same id
  //      represent two declarations of the same capability — likely a
  //      copy-paste error; rejected at load time so the principal sees the
  //      duplication immediately rather than the registry surfacing the
  //      "last write wins" silently.
  //
  //   2. Every `provided_by[]` reference resolves to a declared `agents[].id`.
  //      Symmetric dangling-reference guard with the agent-side reference
  //      check below. A capability claiming to be provided by an agent
  //      that doesn't exist would silently never run; we fail fast at
  //      config load.
  //
  //   3. Every `agents[].runtime.capabilities[]` entry exists in the
  //      top-level `capabilities[]` catalog. This is the core A.6.3
  //      requirement: per-agent capability annotations REFERENCE the
  //      catalog by id; references that don't resolve are configuration
  //      errors, not silent runtime degradations.
  //
  // Implementation note: Zod's `.refine()` short-circuits on the first
  // failing predicate, so we run the cheap structural checks first
  // (unique catalog ids) before the cross-set walks (provider / consumer
  // reference resolution). The Set construction and lookups are O(n+m)
  // per check, which is well below any realistic config size.
  .refine(
    (config) => {
      const ids = config.capabilities.map((c) => c.id);
      return new Set(ids).size === ids.length;
    },
    {
      message: "capability ids must be unique within the top-level capabilities[] block",
      path: ["capabilities"],
    },
  )
  // Document-level checks 2 + 3 (provider / consumer dangling references)
  // use `superRefine` so the error message can name the specific dangling
  // id and the specific config key that's at fault. Each issue is reported
  // at a path that points to the offending array entry (`capabilities[i]`
  // / `agents[j].runtime.capabilities`) so a YAML-aware loader can render
  // the error in line with the source.
  //
  // We emit ALL dangling references (not just the first) so a config with
  // many broken references surfaces them as a batch rather than the
  // principal having to fix-and-rerun per failure.
  .superRefine((config, ctx) => {
    const agentIds = new Set(config.agents.map((a) => a.id));
    const declaredAgentList = [...agentIds].sort().join(", ") || "(none)";
    for (let capIdx = 0; capIdx < config.capabilities.length; capIdx++) {
      const cap = config.capabilities[capIdx];
      if (!cap) continue;
      for (let providerIdx = 0; providerIdx < cap.provided_by.length; providerIdx++) {
        const providerId = cap.provided_by[providerIdx];
        if (providerId !== undefined && !agentIds.has(providerId)) {
          ctx.addIssue({
            code: "custom",
            message:
              `capability "${cap.id}" lists provider agent "${providerId}" in provided_by[], ` +
              `but no agent with that id is declared in agents[] ` +
              `(declared agent ids: ${declaredAgentList})`,
            path: ["capabilities", capIdx, "provided_by", providerIdx],
          });
        }
      }
    }
  })
  // B-0 (cortex#1021, design-bot-packs §7 + §11) — the per-agent
  // capability-reference check (formerly check #3) is RETIRED.
  //
  // It used to require every `agents[].runtime.capabilities[]` entry to exist
  // in the top-level `capabilities[]` catalog, forcing a principal who adds an
  // agent to ALSO hand-edit the catalog. That manual cross-edit is exactly the
  // step the bot-packs design removes: an agent declaring `runtime.capabilities:
  // [X]` IS, by declaration, a provider of X, and
  // `deriveEffectiveCapabilityCatalog` (`src/common/agents/capability-catalog.ts`)
  // synthesizes a catalog entry for a declaration-only capability at boot/reload.
  //
  // What is INTENTIONALLY preserved (checks #1 + #2 above, untouched):
  //   - top-level capability ids stay unique;
  //   - an EXPLICIT `provided_by[]` entry that names a nonexistent agent is
  //     still rejected (the typo guard) — derived providers can only ever be
  //     real agent ids because they come from the agent list itself.
  //
  // Backwards compatibility: a config whose catalog already lists every
  // declared capability validates EXACTLY as before (the derivation is a no-op
  // for it). Only the previously-rejected "declared but uncatalogued" shape
  // changes — it now validates and derives.
  //
  // Sage cortex#1027 — the retired check #3 left an empty `.superRefine(() => {})`
  // in the chain as a "where re-tightening would go" marker. That is dead code
  // that runs on every parse and an attractive-but-misleading home for future
  // validation logic, so it is removed. If the per-agent capability-reference
  // check ever needs re-introducing, it belongs as a NEW named `.superRefine`
  // here with its own rationale — not resurrected from a no-op stub.
  //
  // ADR 0001 (supersedes cortex#661) — federated accept/deny subject scope.
  //
  // Every `policy.federated.networks[].accept_subjects[]` / `deny_subjects[]`
  // pattern MUST begin with `federated.{my-principal}.{my-stack}.` — the
  // RECEIVING stack's own identity. ADR 0001 removed the network from the wire:
  // a stack accepts federated traffic addressed to its own principal/stack
  // (`federated.{principal}.{stack}.…`, the same identity grammar as `local.*`),
  // so the accept/deny lists scope to that identity, NOT to a `federated.{network_id}.`
  // prefix (the cortex#661 grammar `CONTEXT.md` forbids).
  //
  // This check lives at the top level (not in `PolicySchema.superRefine`)
  // because the receiving principal + stack come from the `principal:` + `stack:`
  // blocks, which the policy sub-schema does not see. `deriveStackId` resolves
  // `{principal}/{stack}` exactly as the runtime does at boot (no `stack:` block
  // ⇒ `{principal}/default`), so the validated prefix matches the subject the
  // runtime emits and subscribes on. The typo-guard intent is preserved: a
  // pattern like `internal.private.>` (or one scoped to a stale network id) fails
  // at config load rather than silently in the surface-router gate.
  .superRefine((config, ctx) => {
    if (config.policy?.federated === undefined) return;
    // The receiving stack's own federated subject scope. The PRINCIPAL segment
    // MUST come from `config.principal.id` — that is the value the runtime stamps
    // into the wire (`resolvePrincipalId(options.principal)` →
    // `MyelinRuntimeOptions.principal` → the `federated.{principal}.{stack}.>`
    // inbound subscription AND `envelope.source` seg[0] on emit). We deliberately
    // do NOT take the principal from `deriveStackId(config).principal`: when an
    // explicit `stack:` block declares a DIFFERENT principal-half (the documented
    // `deriveStackId` "override path" — e.g. `principal.id: andreas` running
    // `stack.id: jcfischer/sage-host`), `deriveStackId().principal` is `jcfischer`
    // while the runtime still subscribes/emits on `federated.andreas.…`. Validating
    // the accept-list against `jcfischer` there would force a prefix that never
    // matches the live subscription — a silent-drop (every inbound federated
    // envelope dropped) that parses clean. Pin the principal to the wire source.
    // The STACK segment is `deriveStackId().stack`, exactly as the runtime resolves
    // it at boot (`derivedStack.stack` → `MyelinRuntimeOptions.stack`).
    const stack = deriveStackId(config).stack;
    const principal = config.principal.id;
    const expectedSubjectPrefix = ownFederatedSubjectScopePrefix(principal, stack);
    config.policy.federated.networks.forEach((network, networkIdx) => {
      const validateSubjectScope = (
        list: readonly string[],
        listName: "accept_subjects" | "deny_subjects",
      ) => {
        list.forEach((pattern, patternIdx) => {
          if (!pattern.startsWith(expectedSubjectPrefix)) {
            ctx.addIssue({
              code: "custom",
              message:
                `policy.federated.networks[${networkIdx}].${listName}[${patternIdx}] ` +
                `"${pattern}" must begin with "${expectedSubjectPrefix}" — the receiving ` +
                `stack's own federated subject scope (ADR 0001: federated subjects carry ` +
                `{principal}.{stack}, the network is never on the wire).`,
              path: [
                "policy",
                "federated",
                "networks",
                networkIdx,
                listName,
                patternIdx,
              ],
            });
          }
        });
      };
      validateSubjectScope(network.accept_subjects, "accept_subjects");
      validateSubjectScope(network.deny_subjects, "deny_subjects");
    });
  })
  // CO-1 (epic cortex#939) — offered capability must EXIST in the stack.
  //
  // An offering names a capability by id; that id MUST resolve to a declared
  // top-level `capabilities[]` entry (the same catalog the agent-side
  // `runtime.capabilities[]` references). Offering a capability the stack does
  // not provide is a config error — you'd be exposing a capability no agent
  // here fulfills, so a consumer that claimed the Offer would dead-letter.
  //
  // This is an ERROR (not a warn) for parity with the existing capability
  // dangling-reference checks above, all of which error — the offering policy
  // is only meaningful relative to a real, provided capability. The check
  // lives here (not in `PolicySchema.superRefine`) because `capabilities[]` is
  // a top-level block the policy sub-schema does not see. Batch-emit so a
  // config with several phantom offerings surfaces all of them in one pass.
  .superRefine((config, ctx) => {
    const offerings = config.policy?.offerings;
    if (offerings === undefined || offerings.length === 0) return;
    const catalogIds = new Set(config.capabilities.map((c) => c.id));
    const declaredCatalog = [...catalogIds].sort().join(", ") || "(none)";
    offerings.forEach((offering, offeringIdx) => {
      if (!catalogIds.has(offering.capability)) {
        ctx.addIssue({
          code: "custom",
          message:
            `policy.offerings[${offeringIdx}] offers capability "${offering.capability}", ` +
            `but no matching entry exists in the top-level capabilities[] catalog ` +
            `(declared capability ids: ${declaredCatalog}). ` +
            `An offering exposes a capability the stack PROVIDES; declare "${offering.capability}" ` +
            `in capabilities[] (with a provided_by[] agent) before offering it.`,
          path: ["policy", "offerings", offeringIdx, "capability"],
        });
      }
    });
  })
  // CO-7 M3 (epic cortex#939) — the PUBLIC-OFFERING ⇒ NON-LOCAL-BACKEND
  // fail-closed gate (design §6 M3, ADR-0008 DD-CO-6). A capability offered at
  // `public` scope runs UNTRUSTED, attacker-controlled PR content; it MUST be
  // isolated on a non-local ExecutionBackend (the F-5b sandbox — cortex#927) so
  // PR code never executes on the principal's host. The backend itself is
  // DEFERRED infra, so CO-7 ships the GATE: a config that offers public while
  // `execution.default` resolves to `local` (the only backend implemented today,
  // and the default) is REJECTED here at config-validation, BEFORE any public
  // consumer is bound. When F-5b lands and the stack points `execution.default`
  // at a declared non-local backend, the gate passes. Lives at the top level
  // (not `PolicySchema.superRefine`) because `execution` is a top-level block the
  // policy sub-schema does not see — same reason as the capability-existence
  // check above. Batch-emits all violations in one pass.
  .superRefine((config, ctx) => {
    const violations = checkPublicOfferingBackendGate(
      config.policy?.offerings,
      { default: config.execution.default, backends: config.execution.backends },
    );
    for (const v of violations) {
      ctx.addIssue({
        code: "custom",
        message: v.message,
        path: ["policy", "offerings", v.offeringIndex, "scopes"],
      });
    }
  });

export type CortexConfig = z.infer<typeof CortexConfigSchema>;

// =============================================================================
// Public-API re-exports — preserve existing import paths for shared types
// =============================================================================

export {
  NetworkClaudeSchema,
  NetworkCloudSchema,
  NetworkFileSchema,
};

/**
 * IAW Phase A.5 re-exports — the stack identity primitive ships in its own
 * module (`./stack.ts`) for tighter ownership, but downstream code that
 * already pulls `CortexConfigSchema` from this file shouldn't need a second
 * import path. Mirror the `NetworkClaudeSchema` re-export pattern above.
 */
export { StackConfigSchema, deriveStackId } from "./stack";
export type { StackConfig, DerivedStackId, DeriveStackIdInput } from "./stack";

/**
 * IAW Phase A.6 re-exports — the capability declaration primitive ships in
 * its own module (`./capability.ts`) for tighter ownership, but downstream
 * code that already pulls `CortexConfigSchema` from this file shouldn't need
 * a second import path. Mirrors the `StackConfigSchema` re-export above.
 */
export { CapabilitySchema } from "./capability";
export type { Capability, CapabilityRate, CapabilityCost } from "./capability";

/**
 * CO-1 (epic cortex#939) re-exports — the capability **offering** policy model
 * ships in its own module (`./offering.ts`); downstream code pulling from this
 * file shouldn't need a second import path. Mirrors the `CapabilitySchema`
 * re-export above. `resolveOffering` is the default-deny resolver CO-2
 * consumes; `OfferScopeSchema`/`AcceptPolicySchema` are the model's public
 * surface.
 */
export {
  OfferingSchema,
  OfferScopeSchema,
  AcceptPolicySchema,
  PublicPredicateSchema,
  PublicPredicateKindSchema,
  resolveOffering,
} from "./offering";
export type {
  Offering,
  OfferScope,
  AcceptPolicy,
  FederatedAccept,
  PublicAccept,
  PublicPredicate,
  PublicPredicateKind,
  PublicLimits,
  ResolvedOffering,
} from "./offering";
