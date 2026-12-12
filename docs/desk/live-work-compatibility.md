# Live work v1 compatibility

[Cortex v6.45.0](https://github.com/the-metafactory/cortex/releases/tag/v6.45.0) is the first release with both the Desk 2.3.0 snapshot and [scoped change notifications](live-work-signal.md). The browser can import the `LiveWorkSnapshot` type from `@the-metafactory/cortex/desk-api`. Read `GET /api/desk/live-work` and check snapshot version 1. A Desk 2.3.0 version header alone cannot establish socket support. Earlier 2.3.0 builds shipped the snapshot first.

## Reproduce the checks

Use a clean checkout containing these checks, Bun and a local `nats-server` executable with JetStream support.

```sh
bun install --frozen-lockfile
bun run test src/surface/mc/__tests__/desk-live-work-integration.test.ts
bun --no-env-file scripts/check-desk-live-work.ts
bun run desk-api:dts:check
bun scripts/check-desk-api.ts
```

The integration test supplies synthetic observations to the five source adapters. The independent process check starts an isolated Cortex CLI and broker. It exercises a failed process, a successful retry, socket denial, disconnect and HTTP recovery. The probe observes both replayed envelopes on the broker and checks the visible attempt count again after Cortex reports the retry. It does not assert where duplicate deliveries were suppressed. The original ledger identity and attempt correlation must both survive. The socket sends no work content.

The checks were added after v6.45.0. To test the original release, export the pinned tag into an empty directory and copy only the two checks from this revision. The generated types and route come from the tagged Git source consumed by Threva.

```sh
git fetch origin tag v6.45.0
test "$(git rev-parse 'v6.45.0^{}')" = af9dbe2c492c7dbe4070ad7ac1d7494e6d1f3674
candidate=$(mktemp -d)
git archive af9dbe2c492c7dbe4070ad7ac1d7494e6d1f3674 | tar -x -C "$candidate"
cp scripts/check-desk-live-work.ts "$candidate/scripts/"
cp src/surface/mc/__tests__/desk-live-work-integration.test.ts "$candidate/src/surface/mc/__tests__/"
cd "$candidate"
grep 'GET /api/desk/live-work' src/desk-api/generated/desk-api.d.ts
grep '/api/desk/live-work' src/desk-api/routes.ts
bun install --frozen-lockfile
bun run test src/surface/mc/__tests__/desk-live-work-integration.test.ts
bun --no-env-file scripts/check-desk-live-work.ts
```

## Compatibility evidence

The pre-feature Threva client at `8ccd758`, built against Desk 2.2.0, loaded Day and all three original Wall panels in Chromium against both isolated releases. The Desk, Studio and My Day reads returned HTTP 200 on both. Live work returned 404 on Cortex v6.38.0 and 200 on v6.45.0. To repeat, point each temporary stack's `mc.ui.dir` to the same client build, open `/` and `/?view=wall`, and inspect the four responses on that origin. Keep any unavailable feature independent of the rest of the display.

## Coverage limits

An installation may support the API with only some sources ready. [Ranger #651](https://github.com/the-metafactory/ranger/issues/651) defines the attempt observations. [Placement and recovery](placement.md) uses a separate resource. [Soma #1358](https://github.com/the-metafactory/soma/issues/1358) tracks authorized session producers. Structured evidence needs a separate [verification policy](../desk-live-work-progress.md). A local process can report a start and a terminal outcome without intermediate progress. [Cortex #3901](https://github.com/the-metafactory/cortex/issues/3901) tracks broker replay for observations missed during an outage.
