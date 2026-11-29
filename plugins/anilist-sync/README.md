# AniList Sync

Keeps your [AniList](https://anilist.co) up to date while you watch on SerikaMoe:

- Finish an episode and its entry's progress moves along. It never moves back, and shows
  you've already completed are left alone.
- A show you start goes to **Watching** (switch off *Add shows that aren't on the list
  yet* to only touch shows already on your list).
- After the last episode it's marked **Completed** with today's date.
- Second cours and other multi-entry seasons land on the right AniList entry, using the
  links set in SerikaMoe's title editor.

## Setup

1. On [anilist.co/settings/developer](https://anilist.co/settings/developer), create a
   client with the redirect URL `https://anilist.co/api/v2/oauth/pin`, and put its id in
   the plugin's settings.
2. Open **Admin → AniList Sync**, follow the link it shows, approve, and paste the token
   AniList gives you.
3. Check **Recent syncs** after finishing an episode.

Each admin links their own AniList. By default only an account's main profile counts,
since profiles share the account's AniList. Tokens are stored in SerikaMoe's database;
revoke one any time under AniList → Settings → Apps. Only `graphql.anilist.co` is
contacted.
