# Storage report

See how full your disks are and what's using the space, under **Admin → Storage**:

- **Disks:** used, free and size for the disks holding your data, media and work folders.
- **In the data folder:** encoded video, uploads, thumbnails, profile pictures, work
  files, plugin data and the database.
- **Encoded video by title**, largest first. Encodes made before the plugin was installed
  are counted together.
- The **media folder**'s size (switch it off for huge or slow network folders).

It warns when a disk is fuller than 90% or has less than 20 GB free (both adjustable), and
points out leftover work files older than two days. Set *Alert webhook* to get a JSON POST
when a disk crosses the line, at most once a day per disk: an
[ntfy](https://ntfy.sh) topic URL works as is.

It measures every 6 hours (adjustable) and on **Measure now**. It only reads: it never
deletes or moves anything.
