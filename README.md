<div align="center">

# SerikaMoe plugins

**Official plugins for [SerikaMoe](https://github.com/serika-dev/SerikaMoe), and the marketplace index that lists them.**

[![Tests](https://github.com/serika-dev/serikamoe-plugins/actions/workflows/release.yml/badge.svg)](https://github.com/serika-dev/serikamoe-plugins/actions/workflows/release.yml)
![Plugin API](https://img.shields.io/badge/plugin%20API-v1-8b5cf6)
![SerikaMoe](https://img.shields.io/badge/SerikaMoe-1.0.141%2B-8b5cf6)
![License](https://img.shields.io/badge/license-MIT-informational)

</div>

Every SerikaMoe instance reads [`index.json`](index.json) from this repository by default.
Open **Admin → Plugins → Marketplace** on your instance to install any of these with one
click. Downloads are checked against the SHA-256 in the index before they're installed.

## Plugins

| Plugin | What it does |
| --- | --- |
| [Discord notifications](plugins/discord-notifications) | Posts to a Discord channel when a title is added, when new episodes are ready (batched per title), and optionally when an encode fails or someone joins. Test message and a log of what was sent under **Admin → Discord**. |
| [track.serika.moe sync](plugins/serikatrack-sync) | Each admin links their [track.serika.moe](https://track.serika.moe) account with a write-scope API key. Finish an episode and the list entry's progress moves along (never back), and the show is marked completed after its last episode. Second cours map to the right entry. |
| [Webhooks](plugins/webhooks) | Sends SerikaMoe's events (titles, episodes ready or failing, library scans, new accounts, finished episodes) to your own URLs as JSON, signed with HMAC-SHA256, with retries and a delivery log. For Home Assistant, n8n or your own scripts. |

> [!WARNING]
> Plugins run inside SerikaMoe with full access to its server, files and database. These
> are reviewed by the Serika team; for anything from another source, read the code first.

## Installing

- **From the marketplace:** Admin → Plugins → **Browse the marketplace** → pick a plugin →
  **Install**, then enable it on its page and fill in its settings.
- **By hand:** download a zip from [Releases](https://github.com/serika-dev/serikamoe-plugins/releases)
  and upload it under Admin → Plugins → Install a plugin.

Updates show up under Admin → Plugins with an **Update all** button. Settings and stored
data are kept.

## Adding your own source

SerikaMoe can read several indexes. Host a JSON file in the same format as
[`index.json`](index.json) on https, and add its URL under **Admin → Plugins → Marketplace →
Sources** (or set `MARKETPLACE_SOURCES` on the server). The format is described in
SerikaMoe's [docs/plugins.md](https://github.com/serika-dev/SerikaMoe/blob/main/docs/plugins.md#the-marketplace).
You can use this repository as a template: `scripts/build.mjs` builds the zips and the
index for any folder of plugins.

## Development

```bash
npm test            # loads every plugin against a fake SerikaMoe API
npm run build       # dist/<id>-<version>.zip + index.json
npm run check       # fails if index.json is out of date (CI runs this)
```

Each plugin is a folder in `plugins/` with a `plugin.json`, an `index.mjs` (plain ES
module, no build step, no dependencies), a `CHANGELOG.md` with a `## <version>` section per
release, and a `meta.json` with its marketplace tags and license. See
[Writing SerikaMoe plugins](https://github.com/serika-dev/SerikaMoe/blob/main/docs/plugins.md).

### Trying the marketplace locally

```bash
npm run build -- --local=http://localhost:8765
cd dist && python3 -m http.server 8765
```

Then run SerikaMoe in development with
`MARKETPLACE_DEV_ALLOW_LOCAL=1 MARKETPLACE_SOURCES=http://localhost:8765/index.json npm run dev`.
Local and http:// sources only work in development.

### Releasing

1. Change the plugin, raise `version` in its `plugin.json` and add a `## <version>`
   section to its `CHANGELOG.md`.
2. `npm run build` and commit the updated `index.json` with the change.
3. Push to `main`. The release workflow checks the index, runs the tests and publishes a
   GitHub release `<id>-v<version>` with the zip for every version that doesn't have one.

The zips are stored without compression and with fixed timestamps, so a build gives the
same bytes (and the same SHA-256) on every machine. A published version can never change:
the build refuses until the version is raised.

## License

[MIT](LICENSE)
