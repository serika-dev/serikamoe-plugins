# Webhooks

Sends SerikaMoe's events to your own URLs, for Home Assistant, n8n, Node-RED or your own
scripts.

## Requests

Each event is a `POST` with a JSON body:

```json
{
  "id": "4c1f…",
  "event": "media.ready",
  "sentAt": "2026-11-28T18:30:00.000Z",
  "instance": "1.0.141",
  "data": {
    "mediaId": "…",
    "episodeId": "…",
    "episode": { "id": "…", "titleId": "…", "season": 1, "number": 5, "name": null, "external": { "anilistId": 1, "malId": 2, "serikaTrackId": null, "episode": 5 } },
    "title": { "id": "…", "title": "…", "kind": "series", "year": 2026 }
  }
}
```

Headers: `X-SerikaMoe-Event`, `X-SerikaMoe-Delivery` (the `id`), and with a signing
secret `X-SerikaMoe-Signature: sha256=<hex HMAC-SHA256 of the raw body>`. Verify it by
computing the same HMAC over the exact bytes you received.

Failed deliveries (no answer, 429 or 5xx) are retried after 5 and 30 seconds. Redirects are
not followed.

## Events

`title.added`, `title.deleted`, `media.queued`, `media.ready`, `media.failed`,
`library.scanned`, `user.created` and `playback.completed` (a viewer finished an episode;
`data` has `userId`, `profileId`, the episode and the title). List the ones you want in the
plugin's settings, one per line.

**Admin → Webhooks** shows recent deliveries and can send a test event.
