# Wall display authority

Wall is opt-in. Standalone and embedded Mission Control read the same YAML configuration. Configure the stack principal and enroll a personal authenticator with `cortex step-up enroll`. A typical local configuration uses separate ports for Day and Wall.

```yaml
port: 8767
governance:
  principals: [owner@example.test]
  local_principal: owner@example.test
wall:
  port: 8768
  displays:
    - displayId: lobby
      name: Lobby
      audience: public
      ceiling: office
```

The optional `displays` list reserves profiles. It contains no secrets. Wall binds IPv4 loopback and accepts only its dedicated hostname, here `http://wall-8768.localhost:8768`. Keep this origin exclusive to Wall. Use Day at `http://127.0.0.1:8767`. External links to the Day shell require a non-Wall referrer while Wall is enabled. For a link that strips its referrer, open Day directly from a bookmark. Cross-origin requests for Day records and WebSockets are refused.

## Personal approval

On Day, `GET /api/desk/wall/v1/displays` returns the dedicated display `origin` and a `displays` array with profile status, even when empty. A disabled listener returns 404. Access requires an explicitly configured stack principal. Each POST to this endpoint additionally requires the current personal TOTP in `X-Cortex-Step-Up-Otp`. Without enrollment Mission Control returns 403. Send JSON with one of these operations.

| Operation | Fields | Result |
| --- | --- | --- |
| register | displayId, name, audience, ceiling | Create a new interactive profile and issue a challenge |
| rotate | displayId | Retire any cookie and pending challenge immediately, restore the default audience and issue a challenge. Use this for the first pairing of a configured display too |
| setAudience | displayId, audience | Change an active display within its ceiling |
| revoke | displayId | Immediately invalidate the cookie and any pending challenge |

Audience order is public, office, personal. The initial audience must be within the ceiling. A challenge is valid for two minutes. Hand it directly to the intended display. Keep it out of URLs, logs and preferences.

## Presentation

On Wall, send a same-origin JSON POST to `/api/desk/wall/v1/pair` containing only the `challenge` field. One exchange succeeds. The 204 response sets a 30-day HttpOnly, Secure, SameSite=Strict cookie without a Domain attribute, scoped to the exact Wall hostname. The browser needs no other stored identity.

`GET /api/desk/wall/v1/session` returns Public for an anonymous display. A paired display gets its current audience and a lease expiry in Unix milliseconds, at most 30 seconds ahead. Recheck before showing content after an interruption and clear content on rejection or lease expiry. Invalid, expired and revoked credentials fail closed. Mission Control checks the registry on every session read. The Wall origin exposes no Day routes or dashboard UI.

The Mission Control database retains profiles, audience choices, deadlines and SHA-256 digests across restarts. Wall binds its port exclusively before applying profile changes. An occupied port leaves existing pairings intact. A failed registry setup releases the port. Changing or removing a configured profile invalidates its pairing on the next successful Wall startup. An unchanged configuration never reactivates a revoked credential. Disabling Wall alone preserves the database. Revoke before disabling to retire a binding permanently.

## Shared layouts

Send a same-origin JSON POST to `/api/desk/wall/v1/layouts` on Day with a current step-up code. Both operations require the configured stack principal and a currently paired target. The Wall origin has no management route. Set Content-Length to the size of the JSON payload, up to 64 KiB. Import `WallLayoutRequest` and `WallLayoutResponse` from `@the-metafactory/cortex/desk-api`.

- Read with `{"op":"read","displayId":"lobby"}`. The reply contains `document` and `presets`. New settings start with Strategic for shared-only ceilings and Operational for displays that can reach Personal. Use the returned preset rectangles for reset previews.
- Save with `op` set to `save`, the same `displayId`, a fresh UUID `requestId` and the complete edited `document` including its opaque revision. Give new layouts temporary IDs such as `new:morning` and reference one from `active` to activate it. Cortex assigns permanent IDs and returns the new document. Reset by replacing the selected layout's preset and panels together, retaining ID and name. Keep drafts in memory.
- Each document holds 1–32 layouts. Use neutral, unique management labels of 1–40 trimmed characters. Only panel IDs and integer rectangles fit in the 12×6 grid. Each visible panel appears once in row then column order, occupies at least 3×2 and cannot overlap. Omission hides a panel. Keep at least one panel.
- Retry the same save with the same request ID. An exact retry of the last accepted change returns its durable result. After a competing change or audience transition, 409 requires a fresh read and explicit review. Discard drafts on 403. Invalid input yields 400. Unsupported or damaged stored settings yield 422 and remain intact for recovery. Version 1 is the first persisted format. Changing a configured profile retains layouts through re-pairing. Removing it retires them.

`WallRegistry.layoutPanels` takes a display credential and a Cortex policy that supplies allowed panels for the current audience. It returns only effective rectangles, repacked on restricted displays, or null when unavailable. `onLayoutChange` is a trusted in-process subscription scoped to one display ID. It invokes the callback without arguments after a committed change. Public and Office omit operational panels. A saved operational-only layout can therefore project to an empty list after a downgrade. The principal can choose Overview or Strategic through Day. Anonymous Public uses Strategic.

## Wall v1 in Cortex 6.54 and Desk 2.6

An older registry lacks principal bindings. On first upgrade Cortex archives those profiles and layouts as unbound. Register interactive displays again, rotate configured displays and pair each screen. A change of the sole configured principal archives prior profiles and settings, retires cookies and challenges, and restores the returning principal’s profiles with fresh layout revisions. Configuration entries apply to the currently configured principal. Configure one principal and enable Desk for strategy. Personal catalog edits use [the catalog API](desk-wall-catalog.md). Import `WallCatalog`, `WallCatalogEdit`, `WallDisplays`, `WallCommand`, `WallApproval`, `WallSnapshot`, `WallSelection` and `WallSignal` from `@the-metafactory/cortex/desk-api` using type-only imports.

Open the dedicated origin directly or follow a link from Day. Only a user-activated, top-level navigation to the bare root may cross sites. With an external UI configured, the only assets are `/wall.html` (also `/`), `/wall.js` and `/wall.css` at the UI directory root. Missing assets return 404. Use a self-contained display bundle with external same-origin script and CSS. Inline scripts, workers, frames, cross-origin connections and Day assets are unavailable.

1. Request `GET /api/desk/wall/v1/capabilities` on Wall before asking for any work. Require HTTP 200 and `{"version":1}`. Show an upgrade notice when unsupported and keep the display isolated. Day can continue independently.
2. Read `GET /api/desk/wall/v1/snapshot` on Wall. The Cortex runtime supplies the audience, effective panel rectangles, [operational coverage and work links](desk/wall-operational.md) and strategy. Storage or configuration failure can yield `strategy: null`. Individual unavailable sources retain their own coverage. Only a paired Personal display can receive operational records. Shared audiences see only explicitly released strategic data, with independent grants for each relationship and masked metric membership.
3. Connect a same-origin WebSocket at `/api/desk/wall/v1/changes` with the same selection. Re-read on open, on the literal text frame `changed`, and every 15 seconds. The Cortex runtime compares the authorized projection on catalog and layout changes and every 15 seconds. Live-work changes refresh only Personal subscriptions for the matching principal. Hidden-only edits send no frame. The socket accepts no client messages.
4. Treat `observedAt` and `expiresAt` as Unix milliseconds. Bound the local lease by 30 seconds from request start even with clock skew. A signal never renews it. Clear all panels and selections, abort reads and discard late results on authority loss, disconnect, expiry or privacy hide. Revalidate on reconnect and reveal. Approval changes retire the old subscription with close code 1008. A stale cookie gets HTTP 401. Rotate and pair again on revocation.

The snapshot and change routes publish their query fields under `selection` in `DeskApiRouteTypes`. Only these optional query fields are accepted, once each. Unknown fields and malformed selections return HTTP 400 before reading sources.

| Field | Choices | Default |
| --- | --- | --- |
| view | portfolio, current, exceptions | portfolio |
| horizon | now, today, this-week, next-30-days | today |
| comparison | baseline, previous-week, previous-month | baseline |
| severity | critical, warning, attention, informational | all |

## Rollout and rollback for Threva

Cortex v6.54.0 introduced the isolated Wall v1 snapshot and change signal in Desk 2.6.0. Cortex v6.54.1 adds release verification with the same Desk contract. Pin the Cortex release for the type-only Desk import. Require the v1 capabilities response on the dedicated origin at runtime, even if the client was built with compatible declarations.

1. Keep Day on its existing origin. Configure the Wall listener and one principal, then enable Desk. Verify the [operational sources](desk/wall-operational.md) and [catalog settings](desk-wall-catalog.md) in the personal workspace.
2. For missions and goals use a Soma build containing [the opt-in catalog from #1359](https://github.com/the-metafactory/soma/issues/1359). The synthetic check used [revision 4a26c47](https://github.com/the-metafactory/soma/commit/4a26c47f306b4914b14f1ed9b33c70fb918f3519). Installing Cortex alone does not establish Soma support. An older executable or missing catalog home leaves those sources unavailable. Independently authorized projects and operational panels remain usable.
3. Test the display URL with no credentials first. Confirm only Public records appear. Pair each screen through personal approval, verify its audience and layout, then check a downgrade and revocation on a synthetic display. Keep the presentation closed if capability or authority checks fail. Never retry a display read against Day.
4. To roll back the display surface, revoke its credentials from Day, remove the optional Wall configuration and restart Mission Control. Keep the Day settings, SQLite database and Soma profile. Confirm the dedicated listener is gone and Day still opens independently. Re-enable the listener and pair again only after verification.

## Combined release verification

Run from a clean Cortex release checkout with its dependencies installed. Point `WALL_PROBE_SOMA` at a local Soma CLI source entry with dependencies installed. The default is `../soma/src/cli.ts`. Record the exact Cortex and Soma revisions, Bun version, gate results and final aggregate JSON for the client. Repeat the probes from the published tag before handing off the release receipt.

```sh
git rev-parse HEAD
git -C ../soma rev-parse HEAD
bun --version
bun run check
bun run desk-api:dts:check
bun run test probe-wall-release wall-snapshot
bun scripts/probe-wall-snapshot.ts
WALL_PROBE_SOMA=../soma/src/cli.ts bun scripts/probe-wall-release.ts
```

The combined probe creates a disposable profile, activation, goal and two missions through local files and the Soma CLI. It starts Mission Control on ephemeral ports with synthetic Day and Live work inputs. It checks the Arc version, generated Desk routes and types, anonymous Public, paired Office and Personal, ceiling enforcement, effective layouts, HTTP isolation, socket changes, downgrade, revocation and independent source loss. Its Personal portfolio contains two missions, one goal, three projects and three work items. The Now horizon follows the one mapped project to both missions. Exceptions include an assessment disagreement, worsening trend, stale reading and never-measured metric. Retain only the aggregate results. Keep full snapshots, codes and cookies out of release notes.

## Synthetic verification

Use `bun run test wall-snapshot` and `bun scripts/probe-wall-snapshot.ts` for live listener coverage. The scenario compares three audiences, invalid selections and origins, hidden and visible changes, a downgrade during an unresolved read, effective layout changes, revocation and independent Day access.

Use `bun run test wall-layout` and `bun scripts/probe-wall-layouts.ts` for the layout checks. The probe exercises both origins, a competing save, denied presentation writes, restart replay, reset and revocation using an isolated database.

Use `bun run test wall-listener wall-registry wall-audience` for the focused tests. For the browser probe, install Chromium, set `PLAYWRIGHT_BROWSERS_PATH` to the absolute browser cache directory and invoke `bun scripts/probe-wall-displays.ts`.

The probe uses a temporary home, a fresh enrollment and one normal Chromium context for Day and Wall. The Wall content security policy permits same-origin connections for pairing and session reads. A separate synthetic context bypasses CSP solely to test cross-origin refusals, including WebSockets. Chromium network events confirm the HTTP status of cross-origin reads. For both WebSocket endpoints the probe also sends direct upgrade requests and requires HTTP 101 for the Day origin and HTTP 403 for the Wall origin.
