# Discord notifications

Posts to a Discord channel when something happens in SerikaMoe:

- **New titles**, with the cover and a link to the title (set *Your SerikaMoe address*).
- **New episodes ready to watch.** Episodes of one title that finish encoding within a
  minute of each other are sent as one message (at most five minutes later).
- **Encodes that fail** and **new accounts**, if you switch them on.

## Setup

1. In Discord, open the channel's settings → **Integrations** → **Webhooks** → **New
   webhook**, and copy its URL.
2. Install the plugin from **Admin → Plugins → Marketplace**, enable it, and paste the URL
   in its settings.
3. Open **Admin → Discord** and press **Send a test message**.

Messages never ping anyone (mentions are switched off), and only Discord webhook URLs are
accepted.
