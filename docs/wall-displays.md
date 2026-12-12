# Wall display authority

Wall is opt-in. The standalone and embedded Mission Control listeners read the same Mission Control YAML. Configure the stack principal and enroll a personal authenticator with `cortex step-up enroll`. A typical local configuration uses separate ports for Day and Wall.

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

The optional `displays` list reserves profiles. It contains no secrets. Wall binds IPv4 loopback and accepts only its dedicated hostname, here `http://wall-8768.localhost:8768`. Keep this origin exclusive to Wall. Use Day at `http://127.0.0.1:8767`. External links to the Day shell require a non-Wall referrer while Wall is enabled. For a link that strips its referrer, open Day directly from a bookmark. Cross-origin requests for Day data and WebSockets are refused.

## Personal approval

On Day, `GET /api/desk/wall/v1/displays` lists profiles and status. Access requires an explicitly configured stack principal. Each POST to this same path additionally requires the current personal TOTP in `X-Cortex-Step-Up-Otp`. Without enrollment the server returns 403. Send JSON with one of these operations.

| Operation | Fields | Result |
| --- | --- | --- |
| register | displayId, name, audience, ceiling | Create a new interactive profile and issue a challenge |
| rotate | displayId | Retire any cookie and pending challenge immediately, restore the default audience and issue a challenge. Use this for the first pairing of a configured display too |
| setAudience | displayId, audience | Change an active display within its ceiling |
| revoke | displayId | Immediately invalidate the cookie and any pending challenge |

Audience order is public, office, personal. The initial audience must be within the ceiling. A challenge is valid for two minutes. Hand it directly to the intended display. Keep it out of URLs, logs and preferences.

## Presentation

On Wall, send a same-origin JSON POST to `/api/desk/wall/v1/pair` containing only the `challenge` field. One exchange succeeds. The 204 response sets a 30-day host-only, HttpOnly, Secure, SameSite=Strict cookie. The browser needs no other stored identity.

`GET /api/desk/wall/v1/session` returns Public for an anonymous display. A paired display gets its current audience and a lease expiry in Unix milliseconds, at most 30 seconds ahead. Recheck before showing content after an interruption and clear content on rejection or lease expiry. Invalid, expired and revoked credentials fail closed. The server checks the registry on every session read. This listener exposes no Day routes or dashboard UI.

The Mission Control database retains profiles, audience choices, deadlines and SHA-256 digests across restarts. Wall binds its port exclusively before applying profile changes. An occupied port leaves existing pairings intact. A failed registry setup releases the port. Changing or removing a configured profile invalidates its pairing on the next successful Wall startup. An unchanged configuration never reactivates a revoked credential. Disabling the listener alone preserves the database. Revoke before disabling to retire a binding permanently.

## Synthetic verification

Run `bun run test wall-listener wall-registry wall-audience`. With Chromium installed, run `bun scripts/probe-wall-displays.ts` with `PLAYWRIGHT_BROWSERS_PATH` set to the absolute browser cache directory. The probe uses a temporary home, a fresh enrollment and one normal Chromium context for Day and Wall. The Wall content security policy permits same-origin connections for pairing and session reads. A separate synthetic context bypasses CSP solely to test cross-origin server refusals, including WebSockets. Chromium network events confirm the HTTP status of cross-origin reads.
