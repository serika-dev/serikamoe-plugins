# Changelog

## 1.1.0

- Renamed to SerikaTrack Sync, and so is its admin page.
- Uses the SerikaTrack key your instance already has (Admin → Settings → Metadata) when it
  can write, so there's no key to enter. By default it syncs the owner's watching; set
  *Who the instance's key syncs* to include everyone.
- Asks for a key only when the instance has none, or only a read-only one, and says which.
- Admins can still link their own key with **Use my own key instead**; keys linked with
  1.0.0 keep working.
- Refuses read-only keys when linking, instead of failing at the first sync.

## 1.0.0

First release.
