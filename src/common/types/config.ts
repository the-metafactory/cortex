import { HOST_NAME_RE } from "../host-name";
import { secretRefKeychainName } from "../inference/secret-ref";
import { DEFAULT_ASSISTANT_NAME } from "./assistant-name";
import { UiSchema } from "../config/ui-directory";
import { DEFAULT_RESULT_BASE_URL } from "../result-base-url";
import { ParserPermissionsSchema } from "./desk-parser";
import { RoutineOptionsSchema } from "./desk-routines";
import { WorkerHandoffOptionsSchema } from "./desk-workers";
import { DeskConversationsSchema } from "./desk-conversations";
import { DeskDispatchSchema } from "./desk-dispatch";
import { MailRoundsSchema } from "./desk-mail-rounds";
/**
 * F-007: Bot Configuration Types
 *
 * Supports both legacy flat format and new instance-list format:
 *   Legacy:  discord: { token: "...", guildId: "..." }
 *   New:     discord: [{ instanceId: "main", token: "...", guildId: "..." }]
 */

import { z } from "zod/v4";
import { SubstratesSchema } from "../substrates/config-home";
import { NKEY_PUBKEY_REGEX } from "./nkey";
import { NatsSubjectsSchema } from "./nats-subjects";
// API-P1.3 (#2063) — the machine-layer model-provider block. Imported from the
// dependency-free leaf (NOT `./cortex-config`, which imports THIS file — that
// would be an eval-order cycle) so both top-level config shapes can carry an
// `inference` block. `cortex-config.ts` re-exports the same symbol.
import { InferenceConfigSchema } from "../inference/inference-config-schema";
import { checkLoopbackSideband, DEFAULT_SIDEBAND_URL, isLoopbackSideband } from "../sideband/loopback";

// =============================================================================
// Helper: typed empty default for nested Zod object schemas.
//
// When every inner field has its own `.default(...)`, Zod parses an empty
// `{}` correctly at runtime — but the parent's `.default()` requires a
// value matching the schema's *output* type, which lists the inner fields
// as required. The cast here narrows once at the helper boundary instead
// of repeating `{} as any` at every call site. The lint suppressions are
// targeted: a single helper carries the unsafety, the call sites stay
// clean.
// =============================================================================
/* eslint-disable @typescript-eslint/no-unnecessary-type-parameters, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any */
function emptyDefault<T>(): T {
  return {} as any;
}
/* eslint-enable @typescript-eslint/no-unnecessary-type-parameters, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any */

// =============================================================================
// v2.0.0 cutover (cortex#297) — legacy per-adapter role / DM / role-resolver
// schemas removed. Authorisation now flows exclusively through the top-level
// `policy:` block on cortex.yaml (`PolicyPrincipalSchema` / `PolicyRoleSchema`
// in `./cortex-config.ts`). Principals upgrading from <v2.0.0 MUST run
// `bun src/cli/cortex/commands/migrate-config.ts <your-config.yaml>` first to
// synthesise the new `policy:` block from their legacy `presence.<platform>.roles[]`
// + `dm.*` blocks. See `docs/design-policy-cutover.md` §16 for the full schema
// delta and `docs/iteration-policy-cutover.md` cortex#297 for the slice scope.
// =============================================================================

// =============================================================================
// TC-0 (Trust & Confidentiality, #628): unified security-posture schema.
//
// Extracted to a single exported schema so BOTH config shapes reference the
// same source of truth — `AgentConfigSchema.security` (legacy bot.yaml) and
// `CortexConfigSchema.security` (cortex.yaml) — exactly as `NatsSubjectsSchema`
// is shared. Without this, a `security:` block written in a cortex.yaml is
// silently stripped by `CortexConfigSchema` and the resolver falls back to the
// `off` default — a fail-OPEN silent downgrade (a principal who writes
// `signing: enforce` would unknowingly run unsigned/non-rejecting).
//
// Every layer defaults OFF so the stack runs unsigned/cleartext for dev; each
// ramps independently `off → permissive → enforce`.
// See docs/design-trust-confidentiality.md §Phase 0 (part of #627).
//
// cortex#1000 EXCEPTION — the `signing` default is seed-aware: when the raw
// config declares `stack.nkey_seed_path` and `signing` is unset, the loader
// (`applySeedAwareSigningDefault` in `src/common/config/loader.ts`) bumps the
// RAW config to `permissive` BEFORE this schema parses. The schema default
// here only lands on seedless stacks (or an explicit value passes through).
//
// - `signing`: off = no signer · permissive = sign + verify but NEVER reject
//   (cryptoVerify:true, rejectEmpty:false, signFailureMode:"fallback") ·
//   enforce = reject unsigned/invalid (rejectEmpty:true, signFailureMode:"drop").
// - `encryption.payload`: off = cleartext · opt-in = seal when the recipient
//   advertises an enc_pub (both accepted) · require = reject cleartext.
// - `encryption.at_rest`: off | on (field-encrypt high-sensitivity columns).
// - `transport.mtls`: off | on (offer client cert) | require (refuse non-mTLS).
//   `transport.tls.{cert_path,key_path,ca_path}` (TC-4d/4e) carry the client
//   cert material consumed when `mtls` is on/require. Key file chmod-600 gated.
//
// The `emptyDefault()` + transform idiom mirrors the `cockpit` block below:
// `.default(emptyDefault())` returns `{}` without re-parsing inner defaults,
// so the transform re-applies them — callers always get the populated shape.
// =============================================================================
export const SecurityPostureSchema = z.object({
  signing: z.enum(["off", "permissive", "enforce"]).default("off"),
  encryption: z.object({
    payload: z.enum(["off", "opt-in", "require"]).default("off"),
    at_rest: z.enum(["off", "on"]).default("off"),
  }).default(emptyDefault()),
  transport: z.object({
    mtls: z.enum(["off", "on", "require"]).default("off"),
    // TC-4d/4e (#627 Phase 4) — client cert/key/ca paths for transport mTLS.
    // CONSUMED only when `mtls` is `on`/`require` (the `buildNatsTlsOptions`
    // builder in `src/common/config/transport-mtls.ts` reads them). The
    // private `key_path` is chmod-600 gated at load (same policy as the
    // nkey-seed / `.creds` loaders); cert + ca are public material. All three
    // are optional so a partial config fails per-mode at connect time (a clear
    // fail-closed error under `require`) rather than being rejected at schema
    // parse — and so the back-compat `off` path never requires these fields.
    tls: z.object({
      cert_path: z.string().optional(),
      key_path: z.string().optional(),
      ca_path: z.string().optional(),
    }).optional(),
  }).default(emptyDefault()),
}).default(emptyDefault()).transform((val) => ({
  /* eslint-disable @typescript-eslint/no-unnecessary-condition */
  signing: val.signing ?? "off",
  encryption: {
    payload: val.encryption?.payload ?? "off",
    at_rest: val.encryption?.at_rest ?? "off",
  },
  transport: {
    mtls: val.transport?.mtls ?? "off",
    ...(val.transport?.tls !== undefined ? { tls: val.transport.tls } : {}),
  },
  /* eslint-enable @typescript-eslint/no-unnecessary-condition */
}));

// =============================================================================
// Instance schemas (new: each platform entry is an instance)
// =============================================================================

export const DiscordInstanceSchema = z.object({
  /** Unique instance ID. Auto-generated from guildId if not provided. */
  instanceId: z.string().optional(),
  /** Whether this instance is active. Default: true. */
  enabled: z.boolean().default(true),
  token: z.string().min(1),
  guildId: z.coerce.string().min(1),
  agentChannelId: z.coerce.string().min(1),
  logChannelId: z.coerce.string().min(1),
  /** Channel ID for worklog threads (G-200). If set, agent tasks get threaded updates. */
  worklogChannelId: z.coerce.string().optional(),
  contextDepth: z.number().int().positive().default(10),
  /** Post agent events to #agent-log. Default: false (opt-in). */
  enableAgentLog: z.boolean().default(false),
  /**
   * F-11: Optional Discord role id to mention on high-priority block
   * notifications. When set, channel posts marked `severity = 'ping'`
   * render `<@&{operatorRoleId}>` in the body. When unset (default),
   * those notifications render as plain channel posts with no mention.
   * See `docs/design-mc-f11-discord-notifications.md` Decision 5.
   */
  operatorRoleId: z.coerce.string().optional(),

  /**
   * cortex#84: Discord user IDs of peer bots that are permitted to
   * trigger this bot. Bot-authored messages are dropped by default to
   * prevent self-loops and unsolicited bot chatter; entries listed here
   * are allowed through the author-bot filter and then handled by the
   * normal role-based access path (so the principal still has to grant
   * each peer bot a role in `roles[]` or `dm.userRoles[]` to actually
   * respond).
   *
   * Each entry is a Discord snowflake. The bot's own user id is NEVER
   * allowed regardless of this list (anti-self-loop guard kept).
   *
   * Bridge field — at MIG-7.2e cortex.ts will switch to reading
   * `agents[].trust` from cortex.yaml and the in-process TrustResolver
   * (see `src/common/agents/trust-resolver.ts`) will populate the
   * effective allowlist automatically for peer bots co-hosted in the
   * same cortex process. This field stays as the cross-process bridge
   * (e.g. Ivy in PAI's local cortex trusting Holly in a server cortex),
   * since the resolver only sees adapters started in its own process.
   */
  trustedBotIds: z.array(z.coerce.string()).default([]),

  /**
   * cortex#709 — DM stack-OWNERSHIP flag. Mirror of the cortex-shape field —
   * `cortex.ts` threads it through to the `DiscordPresence` it builds, and the
   * adapter drops DM-scoped `messageCreate` early when `false`.
   *
   * @see DiscordPresenceSchema.dmOwner in `cortex-config.ts` for the canonical
   * principal-facing description, default (`true`), and misconfiguration
   * semantics.
   */
  dmOwner: z.boolean().default(true),

  /**
   * MIG-3b / cortex#205: NATS subject patterns this Discord adapter renders
   * to chat. Mirror of the cortex-shape field — `flattenDiscordPresences`
   * threads it through verbatim.
   *
   * @see DiscordPresenceSchema.surfaceSubjects in `cortex-config.ts` for the
   * canonical principal-facing description, IoAW examples, and contract.
   */
  surfaceSubjects: z.array(z.string().min(1)).default([]),
  /**
   * MIG-3b / cortex#207: Discord channel id for the bus → chat render
   * fallback. Mirror of the cortex-shape field — `flattenDiscordPresences`
   * threads it through verbatim.
   *
   * @see DiscordPresenceSchema.surfaceFallbackChannelId in `cortex-config.ts`
   * for the canonical principal-facing description.
   */
  surfaceFallbackChannelId: z.coerce.string().optional(),
});

export type DiscordInstance = z.infer<typeof DiscordInstanceSchema>;

export const MattermostInstanceSchema = z.object({
  /** Unique instance ID. Auto-generated if not provided. */
  instanceId: z.string().optional(),
  /** Whether this instance is active. Default: true. */
  enabled: z.boolean().default(true),
  callbackPort: z.number().int().default(8080),
  triggerWord: z.string().optional(),
  webhookUrl: z.string().optional(),
  apiUrl: z.string().optional(),
  apiToken: z.string().optional(),
  webhookToken: z.string().optional(),
  /** Channel IDs to poll. If empty, uses search API (public channels only). */
  channels: z.array(z.string()).default([]),
  pollIntervalMs: z.number().int().positive().default(3000),
  /** Mattermost user IDs allowed to trigger the bot. Empty = allow all. */
  allowedUsers: z.array(z.string()).default([]),
});

export type MattermostInstance = z.infer<typeof MattermostInstanceSchema>;

/**
 * Slack instance (legacy AgentConfig shape). Mirror of
 * `SlackPresenceSchema` in `./cortex-config.ts` — `flattenSlackPresences`
 * in `src/common/config/loader.ts` threads cortex.yaml's
 * `agents[].presence.slack` blocks through to entries of this shape so
 * the boot path in `src/cortex.ts` can iterate `config.slack` uniformly
 * with `config.discord` and `config.mattermost`.
 *
 * See `SlackPresenceSchema` for the canonical field docstrings.
 */
export const SlackInstanceSchema = z.object({
  /** Unique instance ID. Auto-generated if not provided. */
  instanceId: z.string().optional(),
  /** Whether this instance is active. Default: true. */
  enabled: z.boolean().default(true),
  botToken: z.string().regex(/^xoxb-/),
  appToken: z.string().regex(/^xapp-/),
  workspaceId: z.coerce.string().regex(/^T[A-Z0-9]+$/),
  channels: z.array(z.object({
    id: z.string().regex(/^[CG][A-Z0-9]+$/),
    name: z.string().min(1),
  })).default([]),
  allowedUserIds: z.array(z.string()).default([]),
  trustedBotIds: z.array(z.coerce.string()).default([]),
  surfaceSubjects: z.array(z.string().min(1)).default([]),
  surfaceFallbackChannelId: z.coerce.string().optional(),
});

export type SlackInstance = z.infer<typeof SlackInstanceSchema>;

// =============================================================================
// Preprocessing: upgrade legacy flat format → instance arrays
// =============================================================================

/**
 * Accept either a single object (legacy) or an array (new).
 * If a single object is provided, wrap it in an array.
 */
function normalizeToArray(val: unknown): unknown {
  if (Array.isArray(val)) return val;
  if (val && typeof val === "object") return [val];
  return [];
}

// =============================================================================
// G-500: Per-network file schemas
// =============================================================================

/**
 * Cloud endpoint configuration for a network.
 *
 * R2.I vocabulary migration (cortex#436) — v4.0.0 BREAKING CUT. The canonical
 * (and only) principal-identity key is `principalId`. The legacy `operatorId`
 * cloud alias that was accepted during the transition release is gone: a block
 * declaring `operatorId` is now rejected as an unknown key (strict object), the
 * same as any other typo. Run `cortex migrate-config <your-config.yaml>` to
 * rewrite a legacy `operatorId:`-shaped config to `principalId:`.
 */
export const NetworkCloudSchema = z.object({
  endpoint: z.string().min(1),
  apiKey: z.string().min(1),
  principalId: z.string().min(1),
  cfAccessClientId: z.string().optional(),
  cfAccessClientSecret: z.string().optional(),
}).strict();

/** Per-network Claude security overrides */
export const NetworkClaudeSchema = z.object({
  allowedDirs: z.array(z.string()).default([]),
  readOnlyDirs: z.array(z.string()).default([]),
  disallowedTools: z.array(z.string()).default([]),
  allowedTools: z.array(z.string()).default([]),
  bashAllowlist: z.object({
    rules: z.array(z.object({
      pattern: z.string(),
      repos: z.array(z.string()).optional(),
    })).default([]),
    repos: z.array(z.string()).default([]),
  }).optional(),
});

/** Per-network GitHub configuration */
export const NetworkGithubSchema = z.object({
  repos: z.array(z.string()).default([]),
  webhookSecret: z.string().default(""),
  /**
   * F-17 — GitHub label that marks a parent issue as a Grove iteration.
   * Defaults to `"iteration"`. The mission-control auto-import path
   * uses this to filter `issues.labeled` webhook events down to the
   * iteration funnel; non-matching labels are no-ops.
   *
   * Per `docs/design-mc-iteration-planning.md` Decision 10 Q6 — the
   * label is explicit (configurable here) so the import surface can't
   * accidentally promote unrelated parent issues. Different networks
   * can run different conventions (e.g. `mc-iteration` vs `iteration`)
   * without a code change.
   */
  iterationLabel: z.string().default("iteration"),
  agentDetection: z.object({
    commitTrailers: z.array(z.string()).default(["Co-Authored-By: Claude"]),
    branchPatterns: z.array(z.string()).default(["^feat/(g|f|i)-\\d+"]),
    commentPatterns: z.array(z.string()).default(["^Starting:", "^Completed:"]),
  }).default({
    commitTrailers: ["Co-Authored-By: Claude"],
    branchPatterns: ["^feat/(g|f|i)-\\d+"],
    commentPatterns: ["^Starting:", "^Completed:"],
  }),
}).default({
  repos: [],
  webhookSecret: "",
  iterationLabel: "iteration",
  agentDetection: {
    commitTrailers: ["Co-Authored-By: Claude"],
    branchPatterns: ["^feat/(g|f|i)-\\d+"],
    commentPatterns: ["^Starting:", "^Completed:"],
  },
});

/**
 * G-500: Network file schema — represents a single networks/*.yaml file.
 */
export const NetworkFileSchema = z.object({
  id: z.string().min(1).regex(/^[a-z0-9-]+$/, "Network ID must be lowercase alphanumeric with hyphens"),
  cloud: NetworkCloudSchema.optional(),
  discord: z.preprocess(normalizeToArray, z.array(DiscordInstanceSchema)).default([]),
  mattermost: z.preprocess(normalizeToArray, z.array(MattermostInstanceSchema)).default([]),
  slack: z.preprocess(normalizeToArray, z.array(SlackInstanceSchema)).default([]),
  github: NetworkGithubSchema,
  claude: NetworkClaudeSchema.optional(),
  operator: z.object({
    operatorDiscordId: z.string().optional(),
    operatorMattermostId: z.string().optional(),
    operatorSlackId: z.string().optional(),
  }).optional(),
});

export type NetworkFile = z.infer<typeof NetworkFileSchema>;

// =============================================================================
// Main config schema
// =============================================================================

export const DESK_TRANSPORTS = ["none", "discord", "command"] as const;
export const AREA_POLICIES = ["local", "cloud"] as const;
export const DMARC_FAIL_ON = ["dmarc", "spf-or-dkim"] as const;
export const DMARC_AFTER = ["archive", "trash"] as const;
export const VOICE_PROVIDERS = ["browser", "elevenlabs"] as const;

import { DeskWakeSchema } from "./desk-wake";

const DeskVoiceSchema = z
  .object({
    enabled: z.boolean().default(true),
    input: z.enum(VOICE_PROVIDERS).default("browser"),
    output: z.enum(VOICE_PROVIDERS).default("browser"),
    wake: DeskWakeSchema.optional(),
    elevenlabs: z
      .object({
        voiceId: z.string().regex(/^[A-Za-z0-9]{8,64}$/, "mc.desk.voice.elevenlabs.voiceId must be an ElevenLabs voice id"),
        apiKeyEnv: z.string().regex(/^[A-Za-z_]\w*$/).default("ELEVENLABS_API_KEY"),
        envFile: z.string().min(1).optional(),
        ttsModel: z.string().min(1).default("eleven_turbo_v2_5"),
        sttModel: z.string().min(1).default("scribe_v1"),
        timeoutSeconds: z.number().int().min(1).max(120).default(20),
      })
      .optional(),
  })
  .refine((v) => (v.input !== "elevenlabs" && v.output !== "elevenlabs") || v.elevenlabs !== undefined, "mc.desk.voice.elevenlabs is required when input or output is elevenlabs");

const DeskInterruptionsSchema = z.object({
  transport: z.enum(DESK_TRANSPORTS).default("none"),
  command: z.array(z.string().min(1)).min(1).optional(),
  timeoutSeconds: z.number().int().min(1).max(120).optional(),
  meetingMinutes: z.number().int().min(0).max(120).default(10),
  mail: z.boolean().default(true),
  reminders: z.boolean().default(true),
  maxAgeMinutes: z.number().int().min(1).max(1440).default(60),
  everySeconds: z.number().int().min(15).max(3600).default(60),
  chime: z.boolean().default(true),
  notifications: z.boolean().default(true),
  holdDuringMeetings: z.boolean().default(true),
}).refine((v) => v.transport !== "command" || v.command !== undefined, "mc.desk.interruptions.command is required when transport is command");

export const CLASSIFIER_FORM_ERROR = "mc.desk.mail.classifier: set either command, or baseUrl and model";

const hasOneClassifierForm = (c: { baseUrl?: string; model?: string; command?: string[] }): boolean =>
  c.command ? !c.baseUrl && !c.model : Boolean(c.baseUrl && c.model);

const UNSAFE_SCHEMES = /^(?:javascript|data|vbscript|file):/i;
const linkTemplate = (name: string) =>
  z
    .string()
    .regex(/^[a-z][a-z0-9+.-]*:/i, `mc.desk.mail.links.${name} must start with a URL scheme`)
    .refine((t) => !UNSAFE_SCHEMES.test(t), `mc.desk.mail.links.${name} may not use a javascript, data, vbscript or file URL`)
    .refine((t) => t.includes("{ref}"), `mc.desk.mail.links.${name} must contain {ref}`);

const deskApiKeyEnv = z.string().refine(
  (value) => /^[A-Za-z_]\w*$/.test(value) || (secretRefKeychainName(value) !== undefined && process.platform === "darwin"),
  "must be an environment variable name or keychain:NAME (macOS only)",
).optional();

const modelFields = (path: string) => ({
  baseUrl: z.url().refine((u) => u.startsWith("https://") || isLoopbackSideband(u), `${path}.baseUrl must use https unless it is a loopback address`).optional(),
  model: z.string().min(1).optional(),
  command: z.array(z.string().min(1)).min(1).optional(),
  commandFormat: z.enum(["prompt", "messages"]).optional(),
  sourcePolicy: z.enum(AREA_POLICIES).optional(),
  apiKeyEnv: deskApiKeyEnv,
  apiKeyFile: z.string().min(1).optional(),
  caFile: z.string().min(1).optional(),
  timeoutSeconds: z.number().int().min(1).max(120).default(30),
});

const endpointSchema = (path: string, timeoutSeconds: number) => z.object({
  baseUrl: z.url().refine((u) => u.startsWith("https://") || isLoopbackSideband(u), `${path}.baseUrl must use https unless it is a loopback address`),
  model: z.string().min(1),
  apiKeyEnv: deskApiKeyEnv,
  apiKeyFile: z.string().min(1).optional(),
  caFile: z.string().min(1).optional(),
  timeoutSeconds: z.number().int().min(1).max(120).default(timeoutSeconds),
}).refine((c) => !(c.apiKeyEnv && c.apiKeyFile), `${path}: set apiKeyEnv or apiKeyFile, not both`);

function jsonModelSchema(path: string, timeoutSeconds: number) {
  const command = z.object({
    command: z.array(z.string().min(1)).min(1),
    sourcePolicy: z.enum(AREA_POLICIES).optional(),
    apiKeyEnv: deskApiKeyEnv,
    apiKeyFile: z.string().min(1).optional(),
    timeoutSeconds: z.number().int().min(1).max(180).default(timeoutSeconds),
    baseUrl: z.never().optional(),
    model: z.never().optional(),
    caFile: z.never().optional(),
  }).refine((c) => !(c.apiKeyEnv && c.apiKeyFile), `${path}: set apiKeyEnv or apiKeyFile, not both`);
  return z.union([endpointSchema(path, timeoutSeconds).safeExtend({ command: z.never().optional(), sourcePolicy: z.enum(AREA_POLICIES).optional() }), command]);
}

const LocalClassifierSchema = z
  .object({ ...modelFields("mc.desk.mail.classifier.local"), timeoutSeconds: z.number().int().min(1).max(180).default(30), maxPerPass: z.number().int().min(1).max(100).default(1), sourcePolicy: z.literal("local", "A local model slot cannot declare cloud access").optional() })
  .refine((c) => !(c.apiKeyEnv && c.apiKeyFile), "mc.desk.mail.classifier.local: set apiKeyEnv or apiKeyFile, not both")
  .refine(hasOneClassifierForm, "mc.desk.mail.classifier.local: set either baseUrl and model, or command")
  .refine((c) => !(c.command && c.caFile), "mc.desk.mail.classifier.local.caFile belongs to the endpoint form; pass a CA to the command in its argv");

const EmbedderEndpointSchema = endpointSchema("mc.desk.mail.embedder", 10);
const StudioFilerAccessSchema = jsonModelSchema("mc.desk.studio.filer", 30).and(z.object({
  maxPerPass: z.number().int().min(1).max(100).default(10),
  contextTokens: z.number().int().min(1).optional(),
  maxOutputTokens: z.number().int().min(1).optional(),
})).refine(c => c.contextTokens === undefined || c.maxOutputTokens === undefined || c.maxOutputTokens < c.contextTokens, "mc.desk.studio.filer: maxOutputTokens must be smaller than contextTokens");
const StudioFilerSchema = StudioFilerAccessSchema.and(z.object({ local: StudioFilerAccessSchema.optional() })).refine(config => config.local?.sourcePolicy !== "cloud", "A local model slot cannot declare cloud access");
const DigestAccessSchema = jsonModelSchema("mc.desk.mail.digest.model", 60);
const DigestModelSchema = DigestAccessSchema.and(z.object({ local: DigestAccessSchema.optional() })).refine(config => config.local?.sourcePolicy !== "cloud", "A local model slot cannot declare cloud access");
const WaitingAccessSchema = jsonModelSchema("mc.desk.mail.waiting.model", 60);
const WaitingModelSchema = WaitingAccessSchema.and(z.object({ local: WaitingAccessSchema.optional() })).refine(config => config.local?.sourcePolicy !== "cloud", "A local model slot cannot declare cloud access");

export const DeskMailWaitingSchema = z.object({
  windowDays: z.number().int().min(1).max(90).default(14),
  afterDays: z.number().int().min(0).max(30).default(4),
  snoozeDays: z.number().int().min(1).max(30).default(2),
  maxPerPass: z.number().int().min(1).max(100).default(10),
  model: WaitingModelSchema.optional(),
});

const clockTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "a time as HH:MM");

const invitationAccount = z.string().trim().min(1).max(64);

const InvitationCalendarSchema = z.union([
  invitationAccount,
  z.strictObject({
    account: invitationAccount,
    calendar: z.string().trim().min(1).max(200).refine((c) => !c.startsWith("-"), "a calendar name, not a flag").optional(),
  }),
]);

export const accountOf = (entry: z.infer<typeof InvitationCalendarSchema>): string => (typeof entry === "string" ? entry : entry.account);

export const DeskMailInvitationsSchema = z.object({
  command: z.array(z.string().min(1)).min(1),
  timeoutSeconds: z.number().int().min(1).max(120).default(30),
  calendarWriter: z.array(z.string().min(1)).min(1).optional(),
  addToCalendar: z
    .array(InvitationCalendarSchema)
    .max(20)
    .refine((entries) => {
      const accounts = entries.map(accountOf);
      return new Set(accounts).size === accounts.length;
    }, "mc.desk.mail.invitations.addToCalendar names an account twice")
    .default([]),
  removeOnDecline: z
    .array(z.strictObject({ account: invitationAccount, command: z.array(z.string().min(1)).min(1) }))
    .max(20)
    .refine((entries) => new Set(entries.map((e) => e.account)).size === entries.length, "mc.desk.mail.invitations.removeOnDecline names an account twice")
    .default([]),
  slots: z
    .object({
      days: z.number().int().min(1).max(14).default(5),
      dayStart: clockTime.default("09:00"),
      dayEnd: clockTime.default("18:00"),
      max: z.number().int().min(1).max(10).default(5),
    })
    .refine((s) => s.dayStart < s.dayEnd, "mc.desk.mail.invitations.slots.dayStart must come before dayEnd")
    .default({ days: 5, dayStart: "09:00", dayEnd: "18:00", max: 5 }),
});

export const DeskMailMirrorSchema = z.object({
  checkAfterUndos: z.number().int().min(0).max(1000).default(2),
  archivedUnread: z.number().int().min(1).max(1000).default(3),
  top: z.number().int().min(1).max(50).default(5),
  openCapMinutes: z.number().int().min(1).max(240).default(15),
});

const DeskWriterArgvSchema = z.array(z.string().min(1)).min(1);
const DeskWriterOwnerSchema = z.string().regex(/^[a-z][a-z0-9-]*$/);
const DeskLabelSchema = (key: string) => z.string().trim().min(1, `mc.desk.ask.writerLabels.note.${key} must not be empty`);
const DeskNoteLabelsSchema = z.strictObject({ objects: DeskLabelSchema("objects"), noun: DeskLabelSchema("noun"), fallback: DeskLabelSchema("fallback") });
const DeskWriterSchema = z.union([DeskWriterArgvSchema, z.strictObject({ command: DeskWriterArgvSchema, owner: DeskWriterOwnerSchema.optional() })]);
type DeskWriterEntry = z.infer<typeof DeskWriterSchema>;
const DeskWritersSchema = z.object({
  calendar: DeskWriterSchema.optional(),
  task: DeskWriterSchema.optional(),
  goal: DeskWriterSchema.optional(),
  note: DeskWriterSchema.optional(),
  reminder: DeskWriterSchema.optional(),
});

function splitDeskWriters<K extends string>(entries: Partial<Record<K, DeskWriterEntry>>, parsed: Partial<Record<K, string>> = {}): { writers: Partial<Record<K, string[]>>; writerOwners?: Partial<Record<K, string>> } {
  const writers: Partial<Record<K, string[]>> = {};
  const writerOwners: Partial<Record<K, string>> = {};
  for (const [kind, entry] of Object.entries(entries) as [K, DeskWriterEntry | undefined][]) {
    if (!entry) continue;
    writers[kind] = Array.isArray(entry) ? entry : entry.command;
    const owner = (Array.isArray(entry) ? undefined : entry.owner) ?? parsed[kind];
    if (owner) writerOwners[kind] = owner;
  }
  return Object.keys(writerOwners).length ? { writers, writerOwners } : { writers };
}

export const FlowOptionsSchema = z.object({ pulse: z.array(z.string().min(1)).min(1) });
export type FlowOptions = z.infer<typeof FlowOptionsSchema>;

const dayOff = z.strictObject({
  workingDays: z.array(z.number().int().min(0).max(6)).max(7),
  overrides: z.record(z.iso.date(), z.enum(["off", "work"])).optional(),
  areas: z.record(z.string().min(1), z.enum(["personal", "routine"])).optional(),
  tasks: z.record(z.string().min(1), z.enum(["personal", "routine", "urgent", "deadline"])).optional(),
});

export type DayOffOptions = z.infer<typeof dayOff>;

export const DeskSchema = z.object({
  weekPreview: z.strictObject({
    start: z.iso.time({ precision: -1 }),
    end: z.iso.time({ precision: -1 }),
  }).refine(window => window.start < window.end, "Week must end after it starts").optional(),
  preparation: z.strictObject({
    overnight: z.iso.time({ precision: -1 }).optional(),
    preWake: z.iso.time({ precision: -1 }),
    phases: z.array(z.iso.time({ precision: -1 })).max(12).default([]),
    appointmentMinutes: z.number().int().min(1).max(180).optional(),
  }).optional(),
  routines: RoutineOptionsSchema.optional(),
  workers: WorkerHandoffOptionsSchema.optional(),
  flows: FlowOptionsSchema.optional(),
  mirror: z.object({ day: z.enum(["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]), time: z.iso.time({ precision: -1 }) }).optional(),
  enabled: z.boolean().default(true),
  displayName: z.string().default(""),
  assistantName: z.string().trim().min(1).max(60).regex(/^[^\r\n]+$/).default(DEFAULT_ASSISTANT_NAME),
  topN: z.number().int().min(1).max(10).default(5),
  myDay: z.object({ cap: z.number().int().min(1).max(7).default(5), dayOff: dayOff.optional() }).optional(),
  ranger: z
    .object({ url: z.string().default(""), bin: z.string().default(""), config: z.string().default("") })
    .default({ url: "", bin: "", config: "" }),
  soma: z.object({ bin: z.string().default(""), catalogHome: z.string().min(1).optional(), projectEdits: z.boolean().optional() }).default({ bin: "" }),
  areas: z
    .array(
      z.object({
        id: z.string().min(1),
        label: z.string().min(1),
        color: z.string().default(""),
        repos: z.array(z.string()).default([]),
        goals: z.array(z.string()).default([]),
        policy: z.enum(AREA_POLICIES).default("cloud"),
      }),
    )
    .default([]),
  conversations: DeskConversationsSchema.optional(),
  dispatch: DeskDispatchSchema.optional(),
  studio: z
    .object({
      dir: z.string().min(1),
      filer: StudioFilerSchema.optional(),
      maxActive: z.number().int().min(1).max(20).default(5),
      personas: z.array(z.string().trim().min(1).max(100).regex(/^[^\r\n]+$/)).max(20).optional(),
      yesFilter: z.array(z.string().trim().min(1).max(200)).min(1).max(12).optional(),
    })
    .optional(),
  sources: z
    .array(
      z.object({
        id: z.string().min(1),
        command: z.array(z.string().min(1)).min(1),
        area: z.string().optional(),
        group: z.string().trim().min(1).max(200).optional(),
        complete: z.array(z.string().min(1)).min(1).optional(),
        availability: z.array(z.string().min(1)).min(1).optional(),
        everySeconds: z.number().int().min(30).max(86_400).default(300),
        timeoutSeconds: z.number().int().min(1).max(300).default(30),
      }),
    )
    .default([]),
  ask: z
    .object({
      parser: z.array(z.string().min(1)).default([]),
      routing: ParserPermissionsSchema.optional(),
      timeoutSeconds: z.number().int().min(1).max(120).default(30),
      writers: DeskWritersSchema.default({}),
      writerOwners: z.partialRecord(DeskWritersSchema.keyof(), DeskWriterOwnerSchema).optional(),
      writerLabels: z.strictObject({ note: DeskNoteLabelsSchema.optional() }).optional(),
      taskMaps: z.array(z.object({ ref: z.string().regex(/^[\w.-]+(?:\/[\w.-]+)+#[1-9]\d*$/), label: z.string().min(1) })).default([]),
      taskCloser: z.array(z.string().min(1)).min(1).optional(),
    })
    .transform(({ writers, writerOwners, ...ask }) => ({ ...ask, ...splitDeskWriters(writers, writerOwners) }))
    .default({ parser: [], timeoutSeconds: 30, writers: {}, taskMaps: [] }),
  interruptions: DeskInterruptionsSchema.default(DeskInterruptionsSchema.parse({})),
  voice: DeskVoiceSchema.default(DeskVoiceSchema.parse({})),
  mail: z
    .object({
      senderNames: z.record(z.string().min(1), z.string().trim().min(1).regex(/^[^\r\n\u2028\u2029]+$/u)).optional(),
      classifier: z
        .object({ ...modelFields("mc.desk.mail.classifier"), timeoutSeconds: z.number().int().min(1).max(180).default(30), maxPerPass: z.number().int().min(1).max(100).default(10), sourcePolicy: z.enum(AREA_POLICIES).default("cloud"), local: LocalClassifierSchema.optional() })
        .refine((c) => !(c.apiKeyEnv && c.apiKeyFile), "mc.desk.mail.classifier: set apiKeyEnv or apiKeyFile, not both")
        .refine(hasOneClassifierForm, CLASSIFIER_FORM_ERROR)
        .refine((c) => !(c.command && c.caFile), "mc.desk.mail.classifier.caFile belongs to the endpoint form; pass a CA to the command in its argv")
        .optional(),
      embedder: EmbedderEndpointSchema.safeExtend({
        local: z.never("mc.desk.mail.embedder.local was removed: every area's mail now uses mc.desk.mail.embedder; delete the key").optional(),
        threshold: z.number().min(0).max(1).default(0.65),
        neighbours: z.number().int().min(5).max(10).default(8),
        windowDays: z.number().int().min(1).max(3650).default(90),
        maxPerPass: z.number().int().min(1).max(1000).default(64),
      }).optional(),
      links: z.object({ mail: linkTemplate("mail").optional(), note: linkTemplate("note").optional() }).optional(),
      actions: z
        .object({
          move: z.array(z.string().min(1)).min(1).optional(),
          trash: z.array(z.string().min(1)).min(1).optional(),
          draft: z.array(z.string().min(1)).min(1).optional(),
          history: z.array(z.string().min(1)).min(1).optional(),
          detail: z.array(z.string().min(1)).min(1).optional(),
          timeoutSeconds: z.number().int().min(1).max(120).default(30),
        })
        .optional(),
      log: z.object({ retentionDays: z.number().int().min(1).max(3650).default(180) }).optional(),
      rules: z
        .object({
          proposeAfter: z.number().int().min(2).max(100).default(8),
          maxPerPass: z.number().int().min(1).max(500).default(20),
          windowDays: z.number().int().min(1).max(3650).default(90),
        })
        .optional(),
      dmarc: z
        .object({
          command: z.array(z.string().min(1)).min(1),
          domains: z.array(z.string().trim().toLowerCase().regex(HOST_NAME_RE, "mc.desk.mail.dmarc.domains holds domain names such as example.org")).min(1, "mc.desk.mail.dmarc.domains needs the domains you own: without them no report can fail").max(100),
          failOn: z.enum(DMARC_FAIL_ON).default("dmarc"),
          after: z.enum(DMARC_AFTER).default("archive"),
          timeoutSeconds: z.number().int().min(1).max(120).default(30),
          maxPerPass: z.number().int().min(1).max(200).default(20),
        })
        .optional(),
      report: z
        .object({
          command: z.array(z.string().min(1)).min(1),
          to: z.email("mc.desk.mail.report.to must be one email address").optional(),
          timeoutSeconds: z.number().int().min(1).max(120).default(30),
        })
        .optional(),
      digest: z
        .object({
          at: z.iso.time({ precision: -1 }).default("07:00"),
          model: DigestModelSchema.optional(),
        })
        .optional(),
      unsubscribe: z
        .object({
          enabled: z.boolean().default(true),
          after: z.number().int().min(1).max(100).default(5),
          timeoutSeconds: z.number().int().min(1).max(60).default(10),
        })
        .optional(),
      mirror: DeskMailMirrorSchema.optional(),
      waiting: DeskMailWaitingSchema.optional(),
      invitations: DeskMailInvitationsSchema.optional(),
      suspicion: z
        .object({
          ownDomains: z.array(z.string().trim().toLowerCase().regex(HOST_NAME_RE, "mc.desk.mail.suspicion.ownDomains holds domain names such as example.org")).max(100),
        })
        .optional(),
    })
    .default({}),
  mailRounds: MailRoundsSchema,
  ruling: z
    .object({
      explainer: z
        .object(modelFields("mc.desk.ruling.explainer"))
        .refine((c) => !(c.apiKeyEnv && c.apiKeyFile), "mc.desk.ruling.explainer: set apiKeyEnv or apiKeyFile, not both")
        .refine(hasOneClassifierForm, "mc.desk.ruling.explainer: set either command, or baseUrl and model")
        .refine((c) => !(c.command && c.caFile), "mc.desk.ruling.explainer.caFile belongs to the endpoint form; pass a CA to the command in its argv")
        .optional(),
    })
    .optional(),
  goals: z
    .object({
      somaBin: z.string().default(""),
      check: z
        .record(
          z.string().regex(/^[A-Za-z][\w.-]{0,63}$/),
          z.object({
            command: z.array(z.string().min(1)).min(1),
            env: z.record(z.string().regex(/^[A-Za-z_]\w*$/), z.string()).default({}),
            timeoutSeconds: z.number().int().min(1).max(300).default(60),
          }),
        )
        .default({}),
    })
    .default({ somaBin: "", check: {} }),
});
const DESK_DEFAULTS = DeskSchema.parse({});

/**
 * MC-I1.S1 (ADR-0005): in-process Mission Control embed schema. Extracted as a
 * SHARED const (fix/c-844) so BOTH top-level config schemas reference the same
 * definition — `AgentConfigSchema` (legacy bot.yaml) and `CortexConfigSchema`
 * (the modern config-split shape every live stack loads). Defining it inline on
 * only one schema is exactly how `mc.enabled: true` got silently stripped for
 * every cortex-shape deployment (the strip-by-default parse drops unknown keys).
 * One definition → the two schemas cannot drift again.
 *
 * Embedded mode deliberately overrides db + cursor + port; an MC yaml at
 * `configPath` governs only hooks / ws / log (ADR-0005 §2). Empty `dbPath` /
 * `port` resolve to the per-slug default / the MC yaml's port at boot.
 */
export const McSchema = z.object({
  enabled: z.boolean().default(false),
  /** Optional MC yaml supplying hooks/ws/log settings. Empty → MC defaults. */
  configPath: z.string().default(""),
  /**
   * Absolute (or leading-`~`) db path. Empty → per-slug default at boot.
   * ONE db per stack is required: the hook cursor lands beside the db
   * (`mc-hook-cursor.json`), so two stacks pointed at the same explicit
   * `dbPath` would share — and race — the cursor (and the db itself). The
   * per-slug default keeps stacks isolated; only override with a path unique
   * to this stack.
   */
  dbPath: z.string().default(""),
  /** Listen port. 0 → fall back to the MC yaml's port (default 8767). */
  port: z.number().int().nonnegative().default(0),
  ui: UiSchema.optional(),
  /**
   * P-14 U0.1 — Tier-3 sideband endpoint (signal cortex-sideband.md §2/§3/§8).
   * MC proxies `/api/observability/*` to this base URL server-side; the
   * browser only ever talks to MC. Default = the sideband's loopback bind on
   * its default port.
   *
   * LOOPBACK-ENFORCED (§3/§8): the sideband is a local-only daemon (it binds
   * `127.0.0.1`, carries no token; the security boundary is the host process
   * boundary). A non-loopback value is REFUSED at parse time — `superRefine`
   * fails the whole config load fail-closed, so the daemon never boots
   * pointed at a non-loopback sideband. The accept set (127.0.0.0/8,
   * `localhost`, `[::1]`, IPv4-mapped loopback) lives in
   * `src/common/sideband/loopback.ts`, the single source of truth re-checked
   * at the proxy request boundary too.
   */
  sideband: z.string().default(DEFAULT_SIDEBAND_URL),
  desk: DeskSchema.optional(),
  /**
   * #1044 — headless MC mode (producer/server split). When `mc.enabled`, the
   * embed always runs `initDatabase` + the `HookStreamPoller` INGESTOR (so the
   * stack's `mission-control.db` is populated from its cc-events). This sub-flag
   * gates ONLY the HTTP/WS server (`startServer`) + the live dashboard surface:
   *
   *   - `server.enabled: true`  (DEFAULT) → FULL MC — db + ingestor + HTTP server
   *     + dashboard, byte-identical to pre-#1044. The ONE pane-serving stack
   *     (meta-factory) runs this and reads every sibling stack's db (#1008).
   *   - `server.enabled: false` → HEADLESS MC — db + ingestor only, NO port
   *     bound, NO dashboard. A lean producer stack (work/halden) runs this so it
   *     cheaply WRITES its db for the pane-of-glass to read, without serving one.
   *
   * Only meaningful when `mc.enabled` is true (an `mc.enabled: false` stack runs
   * no embed at all). Default ON preserves every existing deployment's behaviour.
   */
  server: z
    .object({
      enabled: z.boolean().default(true),
    })
    .default(emptyDefault()),
  /**
   * #989 part-1 — LOCAL same-principal stack aggregation on the Network view.
   *
   * When `enabled`, the dashboard-serving daemon auto-discovers the principal's
   * OTHER local stacks (by scanning the config root for sibling config-split
   * dirs), opens a READ-ONLY subscriber to each one's local loopback NATS bus,
   * and folds its `agent.*` presence into the shared presence registry — so the
   * Network view shows ALL of a principal's local stacks as distinct
   * stack-hubs, not just the serving one. This is a LOCAL read-only
   * multi-subscription (same principal, loopback buses the principal owns);
   * NO federation, NO cross-principal trust.
   *
   * **Discovered-sibling creds (#2536).** A discovered sibling is NEVER
   * connected with its own stack `nats.credsPath` (that would hand this stack
   * the sibling stack's full user in the sibling's account). A sibling with a
   * `credsPath` connects with a per-sibling observer file,
   * `~/.config/nats/creds/mc-observer-<self>-to-<sibling>.creds`, accepted only
   * when its user JWT denies publish `>` and subscribes only under
   * `local.<principal>.<sibling>.agent.`. Otherwise the sibling's hub stays dark
   * and boot logs the mint commands. A sibling with no `credsPath` (open bus)
   * is connected unauthenticated, as before.
   *
   * **Default ON.** The principal runs several stacks on one machine and expects
   * the localhost pane to be the one-pane-over-all-my-stacks surface (#989); a
   * single-stack deployment is unaffected because discovery simply finds no
   * siblings (an empty config root ⇒ a no-op). The cost is bounded (one extra
   * read-only loopback NATS connection per discovered sibling), and any
   * unreachable sibling degrades to absent rather than affecting the serving
   * stack. Set `enabled: false` to pin the pane to the serving stack only.
   *
   * **`stacks[]` (explicit override).** When non-empty, this EXACT list is the
   * sibling roster and auto-discovery is skipped (precedence: explicit >
   * discovery). Each entry pins a sibling's `{stack}`, `{principal}`, bus `url`,
   * and `credsPath`, which is used as-is (no scope check). Point it at a scoped
   * observer, not the sibling stack's own creds. Use it to add a bus the scan
   * can't see or to narrow the roster. Empty (the default) ⇒ auto-discover.
   */
  aggregateLocalStacks: z
    .object({
      enabled: z.boolean().default(true),
      /**
       * #1008 — DB-read pane-of-glass aggregation. When ON (default), the
       * dashboard-serving daemon reads each discovered LOCAL sibling stack's own
       * `mission-control.db` READ-ONLY and merges its sessions+agents into the
       * `/api/working-agents` + `/api/agents` feeds, origin-tagged — so the pane
       * shows ALL local stacks as hubs with their session TREES (the full local
       * picture: sessions AND agents), with NO bus / NO presence-publish.
       *
       * This is the principal-chosen PRIMARY mechanism for LOCAL siblings and
       * SUPERSEDES the bus-presence path (#989) for them: when `dbRead` is on,
       * the #989 sibling-PRESENCE bus aggregator is gated OFF for LOCAL siblings
       * to avoid double-counting (DB-read owns local; the bus path stays for
       * FEDERATED/cross-principal peers whose dbs live on another machine). Set
       * `dbRead: false` to fall back to the #989 bus-presence path for local
       * siblings (agents only, no session trees).
       *
       * Default ON. Cheap (per-request read-only SQLite open of the principal's
       * OWN dbs on their OWN machine — ADR-0005 satisfied); a sibling db that is
       * missing/locked/too-old degrades to absent, never crashing the feed.
       */
      dbRead: z.boolean().default(true),
      /**
       * Config root to scan for sibling stacks. Empty ⇒ the serving stack's own
       * config dir's parent (the conventional `~/.config/cortex`). Leading `~`
       * is expanded at boot.
       */
      configRoot: z.string().default(""),
      /** Explicit sibling roster — OVERRIDES discovery when non-empty. */
      stacks: z
        .array(
          z.object({
            stack: z.string().min(1),
            principal: z.string().min(1),
            url: z.string().min(1),
            credsPath: z.string().min(1),
          }),
        )
        .default([]),
    })
    .default(emptyDefault()),
}).default(emptyDefault()).superRefine((val, ctx) => {
  // Loopback enforcement (§8: "Cortex MUST refuse to set a non-loopback host").
  // Only check when a value is present; the `.default()` supplies a loopback
  // URL so the all-defaults path is always valid.
  const raw = val.sideband;
  if (typeof raw === "string" && raw !== "") {
    const check = checkLoopbackSideband(raw);
    if (!check.ok) {
      ctx.addIssue({
        code: "custom",
        path: ["sideband"],
        message: `mc.sideband: ${check.reason}`,
      });
    }
  }
  const rangerUrl = val.desk?.ranger.url ?? "";
  if (rangerUrl !== "") {
    const check = checkLoopbackSideband(rangerUrl);
    if (!check.ok) ctx.addIssue({ code: "custom", path: ["desk", "ranger", "url"], message: `mc.desk.ranger.url: ${check.reason}` });
  }
}).transform((val) => ({
  // `.default(emptyDefault())` returns `{}` literally rather than re-parsing
  // the inner defaults, so the fields would be undefined. Re-apply the inner
  // defaults so callers get the populated shape. The `??` chains are
  // load-bearing (not redundant) for the all-defaults parse path.
  /* eslint-disable @typescript-eslint/no-unnecessary-condition */
  enabled: val.enabled ?? false,
  configPath: val.configPath ?? "",
  dbPath: val.dbPath ?? "",
  port: val.port ?? 0,
  ...(val.ui ? { ui: val.ui } : {}),
  sideband: val.sideband ?? DEFAULT_SIDEBAND_URL,
  desk: val.desk ?? DESK_DEFAULTS,
  // #1044 — re-apply the nested default ({} from `.default(emptyDefault())`
  // would leave `enabled` undefined on the all-defaults parse path). The `??`
  // chain is load-bearing, same as `aggregateLocalStacks` below.
  server: {
    enabled: val.server?.enabled ?? true,
  },
  // #989 — re-apply the nested default ({} from `.default(emptyDefault())`
  // would otherwise leave the inner fields undefined). The `??` chain is
  // load-bearing for the all-defaults parse path, same as the leaves above.
  aggregateLocalStacks: {
    enabled: val.aggregateLocalStacks?.enabled ?? true,
    dbRead: val.aggregateLocalStacks?.dbRead ?? true,
    configRoot: val.aggregateLocalStacks?.configRoot ?? "",
    stacks: val.aggregateLocalStacks?.stacks ?? [],
  },
  /* eslint-enable @typescript-eslint/no-unnecessary-condition */
}));

// glossary-ignore: run
export const VigilFallbackEmailSchema = z.object({
  command: z.string().min(1),
  account: z.string().min(1),
  to: z.string().min(1),
  timeout_ms: z.number().int().positive().default(10000),
});

export const LedgerSchema = z.object({
  archive_dir: z.string().min(1).optional(),
}).prefault({});

export const VigilSchema = z.object({
  proposal_token_env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
  proposal_timeout_ms: z.number().int().positive().max(300_000).default(30_000),
  result_base_url: z.url({ protocol: /^https?$/ }).default(DEFAULT_RESULT_BASE_URL),
  enabled: z.boolean().default(false),
  /** Per-subject cadence in milliseconds; only jobs and goal state can go stale. */
  cadence: z.record(z.string(), z.number().int().positive()).default({}),
  soma_homes: z.record(z.string().regex(/^[A-Za-z0-9_-]+$/), z.string().min(1)).default({}),
  fallback: z.object({ email: VigilFallbackEmailSchema.optional() }).optional(),
}).prefault({});

/**
 * G-1113 ML.5: Mission Control Cockpit live-refresh schema. SHARED const
 * (fix/c-844) for the same reason as {@link McSchema} — referenced by both
 * `AgentConfigSchema` and `CortexConfigSchema` so the cockpit block survives
 * the cortex-shape parse. When `enabled`, the bot runs `refreshCockpit` on
 * `refreshIntervalMs` (plan-doc ingestion → work-item ingestion → attention
 * reconcile) and publishes `system.attention.*` notifications; `attention.
 * channel` is the review-sink destination those render to (empty → notifications
 * stay on the bus but aren't routed).
 */
export const CockpitSchema = z.object({
  enabled: z.boolean().default(false),
  /** Path to the plan/iteration docs dir (relative to cwd or absolute). */
  docsDir: z.string().default("docs"),
  /** Default repo ("owner/name") for short umbrella refs + doc URLs. */
  repo: z.string().default(""),
  /** Refresh interval in ms (default 5 min). */
  refreshIntervalMs: z.number().int().positive().default(300_000),
  /** Attention notification destination (the review-sink's attentionRouting). */
  attention: z.object({
    surface: z.string().default("discord"),
    channel: z.string().default(""),
    thread: z.string().optional(),
  }).default(emptyDefault()),
}).default(emptyDefault()).transform((val) => ({
  // `.default(emptyDefault())` returns `{}` literally rather than re-parsing
  // the inner defaults, so `cockpit.attention` would be undefined. Re-apply the
  // inner defaults so callers get the populated shape. The `??` chains are
  // load-bearing (not redundant) for the all-defaults parse path.
  /* eslint-disable @typescript-eslint/no-unnecessary-condition */
  enabled: val.enabled ?? false,
  docsDir: val.docsDir ?? "docs",
  repo: val.repo ?? "",
  refreshIntervalMs: val.refreshIntervalMs ?? 300_000,
  attention: {
    surface: val.attention?.surface ?? "discord",
    channel: val.attention?.channel ?? "",
    ...(val.attention?.thread !== undefined && { thread: val.attention.thread }),
  },
  /* eslint-enable @typescript-eslint/no-unnecessary-condition */
}));

/**
 * F-11: grove platform-level config (cross-cutting, not bound to a single
 * platform adapter). Extracted as a SHARED const (fix/c-844) so BOTH top-level
 * config schemas reference the same definition — `AgentConfigSchema` (legacy
 * bot.yaml) and `CortexConfigSchema` (the modern config-split shape every live
 * stack loads). Defining it inline on only one schema is exactly how
 * `grove.baseUrl` got silently stripped for every cortex-shape deployment (the
 * strip-by-default parse drops unknown keys), leaving dashboard deep-links in
 * attention notifications pointed at `undefined`/localhost instead of the
 * configured public host. One definition → the two schemas cannot drift again.
 * See `docs/design-mc-f11-discord-notifications.md` Decision 6.
 *
 * - `notifications.discord` — master toggle for the F-11 Discord push surface.
 *   Default `false`; explicit off-by-default avoids surprising principals with
 *   a DM torrent after a fresh install.
 * - `baseUrl` — used to build dashboard deep links in notification bodies.
 *   Empty (the default) → callers fall back to `http://localhost:${port}`;
 *   Tier 2 should set `https://grove.meta-factory.ai`.
 */
export const GroveSchema = z.object({
  notifications: z.object({
    discord: z.boolean().default(false),
  }).default(emptyDefault()),
  baseUrl: z.string().default(""),
}).default(emptyDefault()).transform((val) => ({
  // Same `emptyDefault()` quirk documented on the `mc`/`cockpit` blocks:
  // `.default(emptyDefault())` returns `{}` literally rather than re-parsing the
  // inner defaults, so `baseUrl` would be `undefined` (not `""`) and
  // `notifications` would be `undefined` when grove is absent — and `notifications`
  // `{}` (so `.discord` undefined) when grove is present but notifications isn't.
  // The deep-link consumers test `config.grove.baseUrl !== ""`, so an `undefined`
  // baseUrl would render `undefined/…` links; reads of `config.grove.notifications.
  // discord` would throw when grove is absent. Re-apply the inner defaults so
  // callers get the populated shape. The `??` chains are load-bearing (not
  // redundant) for the all-defaults parse path.
  /* eslint-disable @typescript-eslint/no-unnecessary-condition */
  notifications: {
    discord: val.notifications?.discord ?? false,
  },
  baseUrl: val.baseUrl ?? "",
  /* eslint-enable @typescript-eslint/no-unnecessary-condition */
}));

export const AgentConfigSchema = z.object({
  agent: z.object({
    name: z.string().min(1),
    displayName: z.string().min(1),
    /**
     * cortex#429 PR-C (deprecation graduation) — `agent.operatorId` and
     * `agent.operatorName` were the legacy v2 fields carrying the principal
     * identity. cortex#427 PR-A migrated every read site to the v3-canonical
     * `principal.id` (surfaced via `LoadedConfig.principal`). cortex#429 PR-C
     * drops the fields entirely; configs that still declare them will see
     * Zod strip them silently (no schema error — Zod default mode) and any
     * downstream consumer that still expects them needs to be re-migrated.
     *
     * v2.0.0 cutover (cortex#297) — `operatorDiscordId/Mattermost/Slack` retired.
     * The principal's platform-side ids live on `PrincipalConfigSchema.discordId/mattermostId/slackId`
     * in cortex-config.ts and are surfaced through `LoadedConfig.principal` for the
     * boot path. Runtime "is this principal an operator?" decisions consult the
     * PolicyEngine via the `operator` capability per the new model.
     */
    /** Principal data residency stamped into `sovereignty.data_residency` on emitted
     *  envelopes (system.*, dispatch.task.*, cc.*). ISO-3166 country code; defaults
     *  to "NZ" when omitted. Principals in AU/EU/US/etc. set this to match their
     *  jurisdiction so envelopes accurately reflect residency for compliance audits. */
    dataResidency: z.string().optional(),
  }),

  /** Discord instances — accepts a single object (legacy) or array (multi-instance) */
  discord: z.preprocess(
    normalizeToArray,
    z.array(DiscordInstanceSchema),
  ),

  /** Mattermost instances — accepts a single object (legacy) or array (multi-instance) */
  mattermost: z.preprocess(
    normalizeToArray,
    z.array(MattermostInstanceSchema).default([]),
  ),

  /**
   * Slack instances — synthesized from `agents[].presence.slack` by the
   * cortex.yaml loader. Empty by default so legacy bot.yaml deployments
   * (which never declared Slack) keep parsing unchanged.
   */
  slack: z.preprocess(
    normalizeToArray,
    z.array(SlackInstanceSchema).default([]),
  ),

  /**
   * Per-substrate deployment config (config-home per substrate). Carried
   * through from CortexConfigSchema by the loader's synth path; declared here
   * too so `AgentConfigSchema.parse` doesn't strip it by default. Read at
   * dispatch time to export the substrate's config-home env var on spawned
   * sessions. See common/substrates/config-home.ts.
   */
  substrates: SubstratesSchema.optional(),

  claude: z.object({
    timeoutMs: z.number().int().positive().default(120_000),
    /** Timeout for async: and team: tasks (default: 15 minutes). These run longer than chat. */
    asyncTimeoutMs: z.number().int().positive().default(900_000),
    additionalArgs: z.array(z.string()).default([]),
    /** Tools to allow when invoked from chat. Empty = no restriction. */
    allowedTools: z.array(z.string()).default([]),
    /** Tools to deny when invoked from chat. Applied on top of allowedTools. */
    disallowedTools: z.array(z.string()).default([]),
    /** Bash command allowlist for Grove sessions. When set, only matching commands are allowed.
     *  Each rule has a regex pattern and optional repo whitelist (for gh CLI).
     *  Requires Bash NOT in disallowedTools. Enforced by bash-guard.hook.ts. */
    bashAllowlist: z.object({
      rules: z.array(z.object({
        pattern: z.string(),
        repos: z.array(z.string()).optional(),
      })).default([]),
      /** Global repo whitelist — applies to all gh commands without per-rule repos. */
      repos: z.array(z.string()).default([]),
    }).optional(),
    /** Directories the agent can access (read+write). Empty = unrestricted. Passed as --add-dir. */
    allowedDirs: z.array(z.string()).default([]),
    /** Directories the agent can read but not modify. Also passed as --add-dir, with write restriction enforced via security preamble. */
    readOnlyDirs: z.array(z.string()).default([]),
    /** cortex#2097 — dedicated per-stack workspace dir; dispatch's cwd fallback when no allowedDirs/dirRestrictions resolve one (a bare stack). Optional; `~` expands. Absent ⇒ canonical default `~/.local/share/metafactory/cortex/<slug>/workspace` (see `canonicalWorkspaceDir` in `../data-path`). */
    workspaceDir: z.string().optional(),
  }),

  attachments: z.object({
    /** Enable attachment support. Default: true. */
    enabled: z.boolean().default(true),
    /** Max file size per attachment in bytes. Default: 10MB. */
    maxFileSizeBytes: z.number().int().positive().default(10 * 1024 * 1024),
    /** Max total attachment size per message in bytes. Default: 25MB. */
    maxTotalSizeBytes: z.number().int().positive().default(25 * 1024 * 1024),
    /** Max number of attachments per message. Default: 10. */
    maxAttachmentsPerMessage: z.number().int().positive().default(10),
  }).default(emptyDefault()),

  execution: z.object({
    /** Default backend name. Default: "local". */
    default: z.string().default("local"),
    /** Future: remote backend configurations */
    backends: z.array(z.object({
      name: z.string(),
      type: z.enum(["cloudflare", "e2b", "ssh", "custom"]),
      endpoint: z.string(),
    })).default([]),
  }).default(emptyDefault()),

  /**
   * API-P1.3 (#2063) — model-provider config (`providers` + `profiles`), the
   * machine-layer block the `ApiAgentHarness` resolves `substrate: api-agent`
   * agents' `inferenceProfile` against. MIRROR of `CortexConfigSchema.inference`
   * (see `./cortex-config.ts` for the full security posture — `env:NAME` secret
   * references, reviewed egress `baseUrl`, policy-bearing `modelClass`).
   * OPTIONAL (not defaulted) so every pre-existing hand-built `AgentConfig`
   * literal + fixture stays valid without change — an absent block reads as
   * `undefined`, and boot substitutes an empty registry (any `api-agent`
   * dispatch then fails closed at the harness).
   */
  inference: InferenceConfigSchema.optional(),

  /** cortex#1792 (S6, ADR-0024 D3/OQ6/OQ9) — external plugin-bundle loading
   *  gate (`system.plugins.external`), default off. MIRROR: see
   *  `CortexConfigSchema.plugins`/`PluginsConfigSchema` in `./cortex-config.ts`
   *  for the full rationale (first-party-renderer exemption, etc). Drop
   *  both on 7.2e. Explicit object default (not `emptyDefault()`) so an
   *  absent `plugins:` block yields `{external: false, signing: "off"}`,
   *  not `{}` — see `cortex-config.ts`'s `emptyDefault` docstring for the
   *  Zod v4 quirk this sidesteps.
   *
   *  cortex#2347 (EBH-5) — `signing` MIRRORS
   *  `PluginsConfigSchema.signing` (`./cortex-config.ts`) field-for-field.
   *  Without it here, `AgentConfigSchema.parse(merged)` (the cortex-shape
   *  synthesis path, `src/common/config/loader.ts`) would silently STRIP
   *  a principal-declared `plugins.signing` off the merged object (Zod
   *  drops unknown keys by default) — the exact "passthrough must mirror
   *  the field" trap the `security`/`mc`/`plugins.external` comments in
   *  `loader.ts`'s `loadCortexShape` already warn about for this file. */
  plugins: z.object({
    external: z.boolean().default(false),
    signing: z.enum(["off", "permissive", "enforce"]).default("off"),
  }).default({ external: false, signing: "off" }),

  /** G-203b: GitHub webhook ingestion */
  github: z.object({
    /**
     * Webhook secret for HMAC signature verification. If empty, webhooks are disabled.
     * G-404: In cloud mode, the Worker has its own webhook secret — this field is not
     * needed locally. Still accepted for local mode where the bot handles webhooks directly.
     */
    webhookSecret: z.string().default(""),
    /** Repos to accept webhook events from (allowlist). Format: "owner/repo". */
    repos: z.array(z.string()).default([]),
    /** Agent attribution heuristics */
    agentDetection: z.object({
      /** Strings to match in commit messages (e.g. "Co-Authored-By: Claude") */
      commitTrailers: z.array(z.string()).default(["Co-Authored-By: Claude"]),
      /** Regex patterns for agent-created branches (e.g. "^feat/(g|f|i)-\\d+") */
      branchPatterns: z.array(z.string()).default(["^feat/(g|f|i)-\\d+"]),
      /** Regex patterns for agent issue comments (e.g. "^Starting:", "^Completed:") */
      commentPatterns: z.array(z.string()).default(["^Starting:", "^Completed:"]),
    }).default(emptyDefault()),
    /**
     * MIG-5.6 (C-106): Local HTTP receiver that publishes webhook payloads
     * as `local.{principal}.github.{event}.{action}` envelopes onto the bus.
     *
     * Opt-in: only started when `enabled: true` AND `webhookSecret` is set
     * (the secret is required for HMAC re-verification at the local hop).
     * The default hostname is `127.0.0.1` — never expose to LAN/internet
     * without an explicit override (HMAC is the only auth).
     */
    receiver: z.object({
      /** Whether to start the local receiver. Default false (opt-in). */
      enabled: z.boolean().default(false),
      /** TCP port to bind. Default 8770. */
      port: z.number().int().positive().default(8770),
      /** Hostname to bind. Default `127.0.0.1` — never `0.0.0.0` unless explicitly chosen. */
      hostname: z.string().default("127.0.0.1"),
    }).default(emptyDefault()),
  }).default(emptyDefault()).transform((val) => ({
    // Zod v4's `.default(value)` returns `value` literally when input is
    // undefined — it does NOT re-parse the default through the inner
    // schema. So even though every inner field has its own `.default(...)`,
    // the parent's `.default(emptyDefault())` produces `{}` at runtime,
    // not the populated shape. This transform manually re-applies the
    // inner defaults so callers get the populated shape regardless of
    // input. The `??` chains LOOK defensive (and the typed-checked lint
    // rules flag them as such), but they're load-bearing — without them,
    // `bot.github.agentDetection` parses as `{}`, breaking
    // cortex-config.test.ts MIRROR sync. Suppressed locally; the
    // `emptyDefault()` runtime quirk is the root cause to fix here, not
    // the defensive `??` checks.
    /* eslint-disable @typescript-eslint/no-unnecessary-condition */
    webhookSecret: val.webhookSecret ?? "",
    repos: val.repos ?? [],
    agentDetection: {
      commitTrailers: val.agentDetection?.commitTrailers ?? ["Co-Authored-By: Claude"],
      branchPatterns: val.agentDetection?.branchPatterns ?? ["^feat/(g|f|i)-\\d+"],
      commentPatterns: val.agentDetection?.commentPatterns ?? ["^Starting:", "^Completed:"],
    },
    receiver: {
      enabled: val.receiver?.enabled ?? false,
      port: val.receiver?.port ?? 8770,
      hostname: val.receiver?.hostname ?? "127.0.0.1",
    },
    /* eslint-enable @typescript-eslint/no-unnecessary-condition */
  })),

  // G-201 `api:` (embedded-dashboard toggle + legacy flat cloud fields) was
  // RETIRED per ADR-0005 / #712 and dropped from this schema in #882 — it was
  // the last `AgentConfigSchema`-only block, a pure-diagnostics divergence from
  // `CortexConfigSchema`. The embedded-dashboard path (`enabled`/`port`/
  // `corsOrigin`/`mode`) is superseded by `mc:` below; its only readers were
  // the dead `config.api.enabled` / `config.api.mode` gates in `src/cortex.ts`.
  // The LEGACY single-file cloud→network migration is unaffected: it reads the
  // pre-parse `raw.api.*` record (`hasLegacyCloudConfig` / `buildLegacyNetwork`
  // in config-loader, and `migrate-config-lib`'s own `LegacyBotYaml.api`), not
  // this parsed block — so dropping the Zod schema does not touch it.

  /**
   * MC-I1.S1 (ADR-0005): in-process Mission Control embed. Supersedes the dead
   * `api.*` embedded-dashboard path (#712). OFF by default (opt-in) so existing
   * deployments are unchanged. When `enabled`, `startCortex` boots the MC v3
   * server in-process (see `src/surface/mc/embed.ts`).
   *
   * Embedded mode deliberately overrides db + cursor + port; an MC yaml at
   * `configPath` governs only hooks / ws / log (ADR-0005 §2). Empty `dbPath` /
   * `port` resolve to the per-slug default / the MC yaml's port at boot.
   */
  mc: McSchema,
  vigil: VigilSchema,
  ledger: LedgerSchema,

  paths: z.object({
    // XDG wave-5 (#1902): the published-events buffer is DATA and moves under the
    // metafactory data root. Literal (not imported) so the value is grep-visible
    // and this schema module stays free of the fs-touching data-path resolver;
    // kept in sync with `PUBLISHED_EVENTS_DIR_DEFAULT` in `common/data-path.ts`
    // and the generated `cortex.yaml` literal in `stack-lib.ts`. Existing pinned
    // `~/.claude/events/published` values are rewritten by the value-migrator
    // (`migrate-published-events-value.ts`); the reader is existence-gated so a
    // pre-cutover box still reads the legacy buffer.
    publishedEventsDir: z.string().default("~/.local/share/metafactory/cortex/events/published"),
    // XDG wave-5 (#1903): rotating logs are STATE and move under the metafactory
    // state root. Literal (not imported) so the value is grep-visible and this
    // schema module stays free of the fs-touching state-path resolver; kept in
    // sync with `LOG_DIR_DEFAULT` in `common/state-path.ts`. Existing pinned
    // `~/.config/grove/logs` values are honoured as-is (logs are append-only /
    // low-risk); the physical carry is done by the gated `migrate-state-dir.ts`.
    logDir: z.string().default("~/.local/state/metafactory/cortex/logs"),
  }).default(emptyDefault()),

  /**
   * F-11: grove platform-level config (cross-cutting, not bound to a single
   * platform adapter). SHARED with `CortexConfigSchema` via {@link GroveSchema}
   * (fix/c-844) so the block survives the cortex-shape strip-by-default parse.
   * See the schema's own docstring above for per-field semantics.
   */
  grove: GroveSchema,

  /**
   * G-1113 ML.5: Mission Control Cockpit live-refresh. OFF by default (opt-in)
   * so existing deployments are unchanged. When `enabled`, the bot runs
   * `refreshCockpit` on `refreshIntervalMs` (plan-doc ingestion → work-item
   * ingestion → attention reconcile) and publishes `system.attention.*`
   * notifications; `attention.channel` is the review-sink destination those
   * render to (empty → notifications stay on the bus but aren't routed).
   */
  cockpit: CockpitSchema,

  /**
   * TC-0 (Trust & Confidentiality, #628): unified security posture toggles.
   * Shared schema (`SecurityPostureSchema`) so the cortex.yaml shape
   * (`CortexConfigSchema.security`) and this legacy-bot.yaml shape stay in
   * lockstep — same source of truth, no silent-strip drift. See the schema's
   * own docstring above for the per-toggle semantics.
   */
  security: SecurityPostureSchema,

  /** G-500: Directory containing per-network YAML files */
  networksDir: z.string().default("./networks"),

  /** G-500: Loaded network configurations (populated by config-loader) */
  networks: z.array(NetworkFileSchema).default([]),

  /**
   * G-1100: NATS / myelin subscriber configuration. Optional — the bot
   * remains installable without NATS configured (per design doc §9
   * coupling rules); when absent, no subscriber is started and grove
   * runs as before. When `url` is present, the bot subscribes to each
   * pattern in `subjects` (default `local.{principal}.>`) and logs received
   * envelopes. Fan-out to specific event handlers lands in subsequent
   * features (G-1101 pilot errand projection, etc.).
   */
  nats: z.object({
    jetstreamTimeoutMs: z.number().int().positive().optional(),
    /** NATS server URL — `nats://localhost:4222` for local development. */
    url: z.string().min(1).refine(
      (s) => s.startsWith("nats://") || s.startsWith("tls://"),
      { message: "nats.url must start with nats:// or tls://" },
    ),
    /** Bearer token for connect-time auth. Optional. */
    token: z.string().optional(),
    /** Connection name surfaced on the server's varz endpoint. */
    name: z.string().default("cortex"),
    /**
     * Subject patterns to subscribe to. Default empty — caller must
     * provide at least one pattern when enabling NATS. The placeholder
     * `{principal}` is substituted with the boot-resolved `principal.id`
     * at runtime so a single template works across principals.
     *
     * MIRROR: `NatsConfigSchema.subjects` in `./cortex-config.ts`. Both use
     * the shared `NatsSubjectsSchema` (IAW CFG.b.3) so a malformed or
     * duplicate pattern fails loudly at load on either config shape.
     */
    subjects: NatsSubjectsSchema,
    /**
     * Absolute path to operator account signing nkey file. Loaded into
     * daemon memory only. File MUST be chmod 600 (loader enforces).
     * Optional — when absent, cortex creds mutation subcommands return
     * exit 2.
     *
     * MIRROR: `NatsConfigSchema.accountSigningKeyPath` in
     * `./cortex-config.ts`. Drop both on MIG-7.2e.
     */
    accountSigningKeyPath: z.string().optional(),
    /**
     * cortex#86 — path to a NATS user `.creds` file for operator-mode
     * connect auth. See `NatsConfigSchema.credsPath` in `./cortex-config.ts`
     * for the canonical docstring; this entry MIRRORS the field so that
     * the migrate-config loader can synthesize an AgentConfig from cortex.yaml
     * without stripping the creds path. Drop both on MIG-7.2e.
     */
    credsPath: z.string().optional(),
    /**
     * MIG-7.2e: NKey identity for envelope signing (MY-400). Optional.
     * Mirror of `NatsConfigSchema.identity` in `./cortex-config.ts` so the
     * loader can synthesize an AgentConfig from cortex.yaml without stripping
     * the identity block. Legacy bot.yaml deployments never set this;
     * cortex.yaml deployments always do.
     */
    identity: z.object({
      seedPath: z.string().min(1),
      publicKey: z.string().regex(
        NKEY_PUBKEY_REGEX,
        "publicKey must be a 56-char NKey user identifier (U + 55 base32 chars)",
      ),
    }).optional(),
  }).optional(),

  /**
   * MIG-7.2d: optional `renderers[]` block for non-agent-bound surfaces
   * (dashboard, pagerduty, …). Additive on the legacy `AgentConfig` so an
   * existing `bot.yaml` keeps loading unchanged; cortex.yaml (post-7.2e
   * migrate-config) emits this field directly off the cortex-config
   * schema. The shape passes through Zod via `z.unknown()` and the
   * stricter parse happens inside `createRenderer` (each variant is its
   * own `RendererSchema` block); a typo at this layer surfaces at the
   * factory rather than at config load.
   */
  renderers: z.array(z.unknown()).optional(),
});

export type AgentConfig = z.infer<typeof AgentConfigSchema>;

// =============================================================================
// G-501: Network-aware routing types
// =============================================================================

/**
 * Network configuration for event routing.
 * Represents a single network's cloud endpoint, API key, and principal identity.
 */
export interface NetworkConfig {
  /** Network identifier (e.g. "metafactory", "default") */
  id: string;
  /** Cloud Worker endpoint URL */
  endpoint: string;
  /** API key for this network */
  apiKey: string;
  /** Principal ID for event attribution (R2.I rename of legacy `operatorId`) */
  principalId: string;
  /** S-001: CF Access service token for machine-to-machine auth (optional) */
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
}

/**
 * Function type for resolving network config by network_id.
 * Used by CloudPublisher to look up endpoint/apiKey/principalId.
 * Returns null if network_id is unknown.
 */
export type NetworkResolver = (networkId: string | undefined) => NetworkConfig | null;

// =============================================================================
// Helpers: backward-compat accessors for code that expects flat config.discord
// =============================================================================

/**
 * Build a "scoped" AgentConfig where `discord` contains a single instance's config.
 * v2.0.0 (cortex#297) — the legacy role-resolver retired; this scoping helper
 * survives for adapters / discord-client code that reads `config.discord[0].guildId`
 * etc. Authorisation flows through `policy:` block now.
 */
export function scopeConfigToDiscordInstance(config: AgentConfig, instance: DiscordInstance): AgentConfig {
  return { ...config, discord: [instance] };
}

export function scopeConfigToMattermostInstance(config: AgentConfig, instance: MattermostInstance): AgentConfig {
  return { ...config, mattermost: [instance] };
}

export function scopeConfigToSlackInstance(config: AgentConfig, instance: SlackInstance): AgentConfig {
  return { ...config, slack: [instance] };
}

/**
 * Get the first Discord instance config (for backward-compat code that
 * expects `config.discord.*` as a flat object). Returns undefined if no instances.
 */
export function getFirstDiscordInstance(config: AgentConfig): DiscordInstance | undefined {
  return config.discord[0];
}

export function getFirstMattermostInstance(config: AgentConfig): MattermostInstance | undefined {
  return config.mattermost[0];
}

export function getFirstSlackInstance(config: AgentConfig): SlackInstance | undefined {
  return config.slack[0];
}

/**
 * Aggregate GitHub repos from top-level config AND all network configs.
 * Returns a deduplicated array of "owner/repo" strings.
 */
export function getAllRepos(config: AgentConfig): string[] {
  const repos = new Set<string>(config.github.repos);
  for (const network of config.networks) {
    for (const repo of network.github.repos) {
      repos.add(repo);
    }
  }
  return [...repos];
}
