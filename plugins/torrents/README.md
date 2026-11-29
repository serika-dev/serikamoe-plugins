# Private Tracker Downloads for SerikaMoe

A [SerikaMoe](https://github.com/serika-dev/SerikaMoe) plugin for people who run their own
**private or local tracker, seedbox or home server**. It downloads with
[aria2](https://aria2.github.io/), follows your tracker's RSS or Torznab feed to pick up new
episodes as they're posted, and hands each finished episode to SerikaMoe's encoder.

It is a separate, optional plugin: SerikaMoe doesn't include it, and nothing is downloaded
unless you install it and point it at your own tracker. **It comes with no trackers,
sources, indexers or search.** It only downloads the feeds, magnet links and `.torrent`
files you give it, using the trackers you add yourself. We don't advocate piracy: use it for
content you have the right to download.

## What it does

- **Subscriptions** (Admin → Plugins → Subscriptions): follow a feed from your tracker and
  download new releases automatically.
  - Feeds: RSS 2.0, Atom and **Torznab** (with its size, info hash and magnet extras). A
    passkey or API key is kept in the plugin's storage, out of the address, and is never
    shown again. Put `{passkey}` in the address where it goes, or let the plugin add
    `?apikey=` (or `?passkey=`, `?key=`, `?token=`).
  - Filters: release group (e.g. only `my-group`), name contains, resolution, words to
    leave out, minimum and maximum size, and an optional regular expression.
  - Each subscription goes to a title and season in your library. Episode numbers are read
    from the release name (`S01E05`, `1x05`, ` - 05`, `E05`, `Episode 5`), with an offset
    for releases numbered across seasons. Batches of many episodes are skipped.
  - Each episode is downloaded once. With **Replace with newer versions** on, a `v2`
    re-release replaces the `v1` you already have.
  - **Only new from now on** (the default) or also download what's already in the feed.
  - Checked on its own interval (default hourly, at least every 10 minutes), so weekly
    episodes are picked up soon after they're posted. Pause and resume any time.
  - **Test**: shows every item in the feed and what would happen to it (download, already
    have it, filtered out and why), without downloading anything. The add form has the
    same test, so you can tune filters before saving.
  - **History**: the last 100 downloads, skips and errors per subscription.
- **Downloads** (Admin → Plugins → Downloads): paste a magnet link, upload a `.torrent` or
  give a `.torrent` URL, with a live table of progress, speed, peers and time left, and
  pause, resume and remove.
- **Straight into your library**: a subscription's episode goes to that exact episode of
  the title and is encoded. If the episode isn't in the title yet (a new weekly one), the
  download waits and is added as soon as the episode exists. Manual downloads are matched
  by file name, like **Add a folder** in SerikaMoe.
- **Resumes**: downloads that were running when SerikaMoe stopped continue from their
  partial files.

Downloads are saved in `<media folder>/Downloads/<id>/` by default.

## Safe fetching

Feeds and `.torrent` files are fetched only from the subscription's own feed host and the
hosts you list under **Allowed hosts**. Plain `http://` and home-network addresses work,
since that's where private trackers usually live, but redirects are checked against the
same list, so a feed can't send the server anywhere else. Cloud metadata addresses are
always refused. Feeds are limited to 5 MB and `.torrent` files to 10 MB, with timeouts.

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

  Without aria2 the plugin still installs and its pages explain what to install.

## Install

1. In SerikaMoe, open **Admin → Plugins → Marketplace**, find **Private Tracker
   Downloads** and click **Install**. (Or download `torrents-<version>.zip` from this
   repository's [releases](https://github.com/serika-dev/serikamoe-plugins/releases) and
   upload it under **Admin → Plugins**.)
2. Open the plugin, check its settings, and turn it on. **Downloads** and
   **Subscriptions** appear in the admin sidebar under Plugins.
3. Under **Subscriptions**, add your tracker's feed, e.g.
   `http://tracker.example.lan/rss?cat=tv` or a Torznab address like
   `http://tracker.example.lan/api?t=tvsearch&q=My+Show`, choose the release group and the
   title, and click **Test** to see what it would pick up.

## Settings

| Setting | Default | |
| --- | --- | --- |
| Download folder | `Downloads` | Inside the media folder unless absolute. |
| Your trackers | none | Your own announce URLs, one per line, added to every download. Optional. |
| Allowed hosts | none | Extra hosts subscriptions may fetch from, e.g. a separate download host. |
| Import finished downloads | on | Hand finished downloads to their title and encode them. |
| Downloads at once | 3 | |
| Download / upload limit | 0 (unlimited) | KiB/s. |
| Seed after finishing | 0 | Minutes to keep sharing a finished download (private trackers often ask for this). |
| Listen port | 51413 | Forward it (TCP + UDP) for more peers. |
| aria2c program | `aria2c` | |

## API

For scripts (admin session required):

```http
GET  /api/plugins/torrents/downloads
POST /api/plugins/torrents/downloads   {"torrentUrl": "http://tracker.example.lan/download/123.torrent", "titleId": "…", "season": 1}
```

## Build

This plugin is written in TypeScript (`src/`). From the root of this repository:

```bash
npm ci
npm test          # includes an end-to-end run against a stand-in aria2c (test/fake-aria2c.mjs)
npm run bundle    # src/ → index.mjs (commit it)
npm run build     # → dist/torrents-<version>.zip and index.json
```

`test/fake-aria2c.mjs` speaks aria2's JSON-RPC and pretends to download, which is handy for
trying the plugin on a machine without aria2: set **aria2c program** to its path (and
`FAKE_ARIA2_SOURCE` to a video file to get real episodes).

## Use responsibly

This plugin is meant for your own tracker and for content you have the right to download.
You are responsible for what you download with it; respect copyright and the laws where
you live. The authors don't host, index or provide any content, trackers or feeds.

## License

[Serika Self-Hostable License 1.0](LICENSE), like SerikaMoe.
