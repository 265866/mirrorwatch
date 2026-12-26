# Use mirrorwatch

Read this page once the [README](../README.md)'s Quick start has mirrorwatch running. It says what
each page of the dashboard shows and what you do there, with screenshots.

## Pages

The dashboard has four pages in its side bar, or in the bar at the bottom on a phone, and a page
for each item you watch.

- **Overview.** How many items are taken down or failing, when the last pass ran and when the next
  one starts, and how full the data disk is. Below that, every item with its status, the reason for
  it, when it was last copied and how much space it takes. A count in the headline, such as
  **2 failing**, filters the list to those. **Run pass** starts a pass now.
- **A repository.** Its status, and a banner when it is taken down or a branch was force-pushed.
  Its tabs:
  - **Code** browses the files of any snapshot and branch or tag, and downloads one file or the
    whole tree as a `.tar.gz`.
  - **Commits** lists the history of a branch, or of one file with **History**.
  - **Snapshots** lists each pass that saw a ref move, appear or disappear.
  - **Compare** shows the commits that are only before or only after a change, and the diff. After
    a force-push it opens on that push, with the commits it dropped.
  - **Releases** lists each kept release with its notes, and downloads one file or all of them as a
    `.tar`.

  **Check now** checks the item outside the pass, and **Git bundle** downloads the whole repository as
  a git bundle.
- **A model.** Each kept revision, newest first, with its files and what changed from the revision
  before. Download one file, or a whole revision as a `.tar`.
- **Alerts.** Every alert mirrorwatch sent, newest first, with the facts it sent to Discord.
  **Mark all read** clears the count beside Alerts, on every device.
- **Watchlist.** Add a repository or a model by `owner/name` or its URL, edit an item's note, and
  turn a repository's releases on or off. The bin stops watching an item; the copies stay. Each
  change writes `mirrorwatch.toml`, and the next pass reads it.
- **Settings.** How often a pass runs, the free space that alerts, the space downloads leave free,
  and the zstd level. Under **Storage**, whether release and model files stay on the data disk, go
  to an S3-compatible bucket as well, or live only in the bucket, the bucket's endpoint, name,
  region and prefix, and an upload limit; beside them, how many files have which copies, whether
  the secrets are set, and the last problem. Saving tests the bucket first, and leaving the page
  with changes that aren't saved asks before they are lost. The theme, light, dark or the system's,
  is kept in this browser only.

Press **?** on any page for its keys. **Ctrl+B** folds the side bar to icons.

## Screenshots

The screenshots show invented data, not a real installation. Every owner, repository, model,
person, commit and alert in them is made up, and the dashboard ran with no network but loopback.

| Page | Desktop | Phone |
| --- | --- | --- |
| **Overview**: every item's status, and the data disk. | [<img src="screenshots/overview-desktop.png" width="480" alt="Overview, desktop">](screenshots/overview-desktop.png) | [<img src="screenshots/overview-phone.png" width="160" alt="Overview, phone">](screenshots/overview-phone.png) |
| **Code**: a taken-down repository's files at its newest snapshot. | [<img src="screenshots/repository-code-desktop.png" width="480" alt="Code tab, desktop">](screenshots/repository-code-desktop.png) | [<img src="screenshots/repository-code-phone.png" width="160" alt="Code tab, phone">](screenshots/repository-code-phone.png) |
| **A file**: one file of a snapshot, with the commit that last changed it. | [<img src="screenshots/repository-file-desktop.png" width="480" alt="A file, desktop">](screenshots/repository-file-desktop.png) | [<img src="screenshots/repository-file-phone.png" width="160" alt="A file, phone">](screenshots/repository-file-phone.png) |
| **Commits**: the history of a branch. | [<img src="screenshots/repository-commits-desktop.png" width="480" alt="Commits tab, desktop">](screenshots/repository-commits-desktop.png) | [<img src="screenshots/repository-commits-phone.png" width="160" alt="Commits tab, phone">](screenshots/repository-commits-phone.png) |
| **Snapshots**: each pass that saw a ref change, a force-push among them. | [<img src="screenshots/repository-snapshots-desktop.png" width="480" alt="Snapshots tab, desktop">](screenshots/repository-snapshots-desktop.png) | [<img src="screenshots/repository-snapshots-phone.png" width="160" alt="Snapshots tab, phone">](screenshots/repository-snapshots-phone.png) |
| **Compare**: the commits a force-push dropped, and the diff. | [<img src="screenshots/repository-compare-desktop.png" width="480" alt="Compare tab, desktop">](screenshots/repository-compare-desktop.png) | [<img src="screenshots/repository-compare-phone.png" width="160" alt="Compare tab, phone">](screenshots/repository-compare-phone.png) |
| **Releases**: kept releases with their notes and files. | [<img src="screenshots/repository-releases-desktop.png" width="480" alt="Releases tab, desktop">](screenshots/repository-releases-desktop.png) | [<img src="screenshots/repository-releases-phone.png" width="160" alt="Releases tab, phone">](screenshots/repository-releases-phone.png) |
| **A model**: kept revisions and their files. | [<img src="screenshots/model-desktop.png" width="480" alt="A model, desktop">](screenshots/model-desktop.png) | [<img src="screenshots/model-phone.png" width="160" alt="A model, phone">](screenshots/model-phone.png) |
| **Alerts**: a takedown, a failing model, force-pushes and a recovery. | [<img src="screenshots/alerts-desktop.png" width="480" alt="Alerts, desktop">](screenshots/alerts-desktop.png) | [<img src="screenshots/alerts-phone.png" width="160" alt="Alerts, phone">](screenshots/alerts-phone.png) |
| **Watchlist**: the watched items, their notes and release settings. | [<img src="screenshots/watchlist-desktop.png" width="480" alt="Watchlist, desktop">](screenshots/watchlist-desktop.png) | [<img src="screenshots/watchlist-phone.png" width="160" alt="Watchlist, phone">](screenshots/watchlist-phone.png) |
| **Settings**: the pass interval, disk limits, compression and how many items are checked at once. | [<img src="screenshots/settings-desktop.png" width="480" alt="Settings, desktop">](screenshots/settings-desktop.png) | [<img src="screenshots/settings-phone.png" width="160" alt="Settings, phone">](screenshots/settings-phone.png) |
