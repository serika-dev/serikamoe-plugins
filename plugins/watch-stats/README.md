# Watch stats

Counts what your household watches, from the moment it's installed, and keeps it all on
your server.

**Admin → Watch stats** shows:

- Hours watched, the last seven days, episodes finished and the longest streak.
- Top titles for any year.
- Every profile's hours, episodes and current and longest watching streaks.
- The last 14 days, day by day.

**A year in review for everyone:** each signed-in account can open
`/api/plugins/watch-stats/wrapped` (add `?year=2026` for another year) to see its own
hours, top five titles, hours per month and best streak, for all its profiles together.
Nobody sees anyone else's. `/api/plugins/watch-stats/me` returns the same as JSON. Turn
it off in the settings.

Watching is counted from playback progress: skipping ahead doesn't count, and an episode
counts as finished once per six hours. Watching from before the plugin was installed
isn't included. **Reset all stats** starts over.
