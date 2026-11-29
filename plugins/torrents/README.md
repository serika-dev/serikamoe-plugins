# Torrent downloads for SerikaMoe

A [SerikaMoe](https://github.com/serika-dev/SerikaMoe) plugin that downloads torrents and
magnet links with [aria2](https://aria2.github.io/), using your own trackers, and hands
finished episodes to SerikaMoe's encoder.

It is a separate, optional plugin: SerikaMoe doesn't include it, and nothing is downloaded
unless you install it and add a download yourself. It ships no sources, indexers or search:
it downloads only the magnet links and `.torrent` files you give it, using the trackers you
choose.

## What it does

- **Admin → Plugins → Downloads**: paste a magnet link, upload a `.torrent` file or give a
  `.torrent` URL. A live table shows progress, speed, peers and time left, with pause,
  resume and remove.
- **Your trackers**: a tracker list in the plugin's settings (one URL per line) is added to
  every download, on top of the torrent's own trackers. Optionally point it at a public
  tracker list URL that's refreshed every 6 hours.
- **Straight into your library**: pick a title when adding a download. When it finishes, its
  video files are matched to that title's episodes by name (`S01E05`, `- 05`,
  `Episode 5`) and queued for encoding, exactly like **Add a folder** in SerikaMoe.
- **Resumes**: downloads that were running when SerikaMoe stopped continue from their
  partial files when it starts again.
- Download and upload limits, downloads at once, seeding time and listen port are all
  settings.

Downloads are saved in `<media folder>/Downloads/<id>/` by default.

## Requirements

- SerikaMoe 1.0.141 or newer.
- **aria2** (`aria2c`) on the server:
  - Debian / Ubuntu: `sudo apt install aria2`
  - Docker: build an image on top of SerikaMoe's with
    ```dockerfile
    FROM serikamoe:latest
    USER root
    RUN apt-get update && apt-get install -y --no-install-recommends aria2 && rm -rf /var/lib/apt/lists/*
    USER node
    ```
  - macOS: `brew install aria2`
  - Elsewhere, set **aria2c program** in the plugin's settings to its full path.

  Without aria2 the plugin still installs and its page explains what to install.

## Install

1. In SerikaMoe, open **Admin → Plugins → Marketplace**, find **Torrent downloads** and
   click **Install**. (Or download `torrents-<version>.zip` from this repository's
   [releases](https://github.com/serika-dev/serikamoe-plugins/releases) and upload it under
   **Admin → Plugins → Install a plugin**.)
2. Open the plugin, check its settings, and turn it on. **Downloads** appears in the admin
   sidebar under Plugins.

## Settings

| Setting | Default | |
| --- | --- | --- |
| Download folder | `Downloads` | Inside the media folder unless absolute. |
| Trackers | a few public trackers | One URL per line; `udp://`, `http://`, `https://`. |
| Public tracker list URL | — | A text file of trackers, e.g. a list from ngosang/trackerslist. |
| Import finished downloads | on | Match and encode downloads chosen for a title. |
| Downloads at once | 3 | |
| Download / upload limit | 0 (unlimited) | KiB/s. |
| Seed after finishing | 0 | Minutes to keep sharing a finished download. |
| Listen port | 51413 | Forward it (TCP + UDP) for more peers. |
| aria2c program | `aria2c` | |

## API

For scripts (admin session required):

```http
GET  /api/plugins/torrents/downloads
POST /api/plugins/torrents/downloads   {"magnet": "magnet:?…", "titleId": "…", "season": 1}
```

## Build

This plugin is written in TypeScript (`src/`). From the root of this repository:

```bash
npm ci
npm test          # includes an end-to-end run against a stand-in aria2c (test/fake-aria2c.mjs)
npm run bundle    # src/ → index.mjs (commit it)
npm run build     # → dist/torrents-<version>.zip and index.json
```

Releases go out like every other plugin here: raise the version in `plugin.json`, add a
`CHANGELOG.md` section, build and push to `main`.

`test/fake-aria2c.mjs` speaks aria2's JSON-RPC and pretends to download, which is handy for
trying the plugin on a machine without aria2: set **aria2c program** to its path (and
`FAKE_ARIA2_SOURCE` to a video file to get real episodes).

## Use responsibly

You are responsible for what you download with this plugin. Only download content you
have the right to, and respect copyright and the laws where you live. The authors don't
host, index or provide any content.

## License

[Serika Self-Hostable License 1.0](LICENSE), like SerikaMoe.
