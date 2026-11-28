# track.serika.moe sync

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

1. On track.serika.moe, go to **Settings → API** and create a key with the **write**
   scope.
2. Install and enable the plugin, then open **Admin → track.serika.moe** and paste the key.

Each admin links their own account. By default only the account's main profile counts, so
other household profiles don't move your list; change *Whose watching counts* to include
every profile.

The key is stored in SerikaMoe's database. Unlinking removes it; deleting the key on
track.serika.moe revokes it everywhere.
