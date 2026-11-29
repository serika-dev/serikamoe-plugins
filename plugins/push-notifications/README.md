# Push notifications

Sends a notification to your phone when something happens in SerikaMoe, through the
service you already use:

| Service | What you need |
| --- | --- |
| [ntfy](https://ntfy.sh) | A topic (and your own server or an access token, if you like) |
| [Gotify](https://gotify.net) | Your server's address and an application token |
| Telegram | A bot token from @BotFather and your chat id |
| [Pushover](https://pushover.net) | An application token and your user key |

You get:

- **New titles**, with a tap-through to the title (set *Your SerikaMoe address*).
- **New episodes ready to watch.** Episodes of one title that finish within a minute of
  each other come as one notification (at most five minutes later).
- **Encodes that fail** and **new accounts**, if you switch them on.
- **Quiet hours** (for example `23:00-08:00`): notifications in that window arrive
  silently, where the service supports it. Failed encodes always make a sound.

## Setup

1. Install from **Admin → Plugins → Marketplace** and enable it.
2. Pick the service in its settings and fill in that service's fields.
3. Open **Admin → Push notifications** and press **Send a test notification**.

For Telegram: send your bot any message, then press **Find my chat id** and copy the id
into the settings.

Requests go only to the ntfy or Gotify server you set, or to `api.telegram.org` and
`api.pushover.net`. On ntfy.sh anyone who knows a topic can read it, so use a long,
random topic name.
