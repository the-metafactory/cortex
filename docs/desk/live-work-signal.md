# Live work change signal

Connect to Mission Control's `/ws/desk/live-work` WebSocket route. A change to the visible Live work projection can send this frame.

```json
{"type":"desk.live-work.changed","version":1}
```

The scoped socket carries only this invalidation frame. Read the current projection from `GET /api/desk/live-work`. Cortex can combine closely spaced changes into one signal, so refetch the whole snapshot.

The upgrade requires a loopback Mission Control listener and the same stack principal authorization as the HTTP snapshot. A browser's `Origin` must match the Mission Control origin. Local clients can omit the header. Cortex checks authority on each upgrade, including reconnects.

Fetch the snapshot when Live work opens or is revealed, after reconnecting, and when the signal arrives. Combine bursts into one trailing fetch. While Live work is visible, reconcile against the snapshot every 15 seconds, even if the socket is unavailable. When Live work is hidden, close the socket, cancel pending reads, and clear rendered work.
