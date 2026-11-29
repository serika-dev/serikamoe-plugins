# Changelog

## 1.1.2

- Tidier wording when Check now reports a download that couldn't start.

## 1.1.1

- **Check now** says when a release couldn't be downloaded, and why, instead of
  "Nothing new to download".
- An error that repeats on every check (the tracker is down, aria2 isn't installed) is
  written to a subscription's history once, not every time.

## 1.1.0

- Now **Private Tracker Downloads**: made for your own private or local tracker, seedbox
  or home server.
- **No trackers are built in any more.** The public tracker defaults and the public
  tracker list setting are gone; add your own tracker's announce URL if you want one.
  If you kept 1.0.0's default list, it's ignored; trackers you entered yourself stay.
- **Subscriptions**: follow an RSS, Atom or Torznab feed from your tracker and download new
  episodes automatically. Filters for release group, name, resolution, excluded words,
  size and a pattern; episode numbers read from the release name, with an offset; v2
  re-releases can replace v1; only new releases or the whole feed; per-subscription check
  interval, pause and resume.
- **Test** a feed (also before saving) to see what would download and why the rest is
  skipped, and a **history** of the last 100 events per subscription.
- Subscription downloads go straight to their episode and are encoded. A new episode that
  isn't in the title yet is added as soon as it is.
- Feeds and `.torrent` files are fetched only from your feed's host and the new **Allowed
  hosts** setting, with redirects checked, size limits and timeouts.

## 1.0.0

- Download magnet links, `.torrent` files and `.torrent` URLs with aria2, from Admin →
  Plugins → Downloads, with a live table of progress, speed, peers and time left.
- Your own trackers (one per line) are added to every download, optionally with a public
  tracker list that's refreshed every 6 hours.
- Pick a title when adding a download: when it finishes, its files are matched to that
  title's episodes and encoded.
- Downloads resume after a restart. Download and upload limits, downloads at once, seeding
  time and listen port are settings.
