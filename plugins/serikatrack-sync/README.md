# SerikaTrack Sync

Keeps your list on [track.serika.moe](https://track.serika.moe) up to date while you watch
in SerikaMoe.

- Finish an episode and the show's progress on your list moves to that episode. Progress
  is only ever raised, and shows you marked completed are left alone.
- A show you hadn't started is set to *Watching* with today's start date; after its last
  episode it's set to *Completed* (switch that off in the settings).
- Titles and seasons need to be linked to AniList or MyAnimeList in SerikaMoe (they are
  when they were added from metadata). A season split over two entries counts each
  episode in the right one.

## Setup

Install and enable the plugin. Then:

- **If your instance already has a SerikaTrack key** (entered in setup or **Admin →
  Settings → Metadata**) with the **write** scope, there's nothing to enter: **Admin →
  SerikaTrack Sync** says *Using this instance's SerikaTrack key* and the owner's watching
  syncs to that account.
- **If it has no key, or one that can only read**, the page says so and asks for a key: on
  track.serika.moe go to **Settings → API keys**, create one with the **write** scope and
  paste it. You can also put that key in Admin → Settings → Metadata to use it for the
  whole instance.

Other admins can link their own key (**Use my own key instead**) to sync to their own
track.serika.moe account. *Who the instance's key syncs* decides whether accounts without
their own key use the instance's key: only the owner (default), or everyone.

By default only an account's main profile counts, so other household profiles don't move
the list; change *Whose watching counts* to include every profile.

The plugin asks for the `serikatrack` permission, which gives it the instance's
track.serika.moe key. Linked keys are stored in SerikaMoe's database; unlinking removes
them, and deleting a key on track.serika.moe revokes it everywhere. Using the instance's key
needs a SerikaMoe with the `serikatrack` plugin permission (since late November 2026); on
older ones every admin links their own key, as in 1.0.0.
