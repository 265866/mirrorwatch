# Design

How mirrorwatch works and why. Update this page in the same change as the code it
describes.

## Goals

mirrorwatch keeps a private copy of GitHub repositories and Hugging Face models that someone chose
to watch, because they might be taken down, and says when one is. It must:

- never lose a version it once kept, even when the owner rewrites history upstream;
- tell a takedown (GitHub's HTTP 451, a model Hugging Face disabled) from a deletion (404), and
  link the notice when the site gives one;
- alert once per change, not once per pass;
- run unattended in a read-only container, recover from a restart without help, and stay within
  the sites' free rate limits for a watchlist of a few hundred items;
- record what it knows where a later dashboard can read it.

It can keep release and model files in an S3-compatible bucket instead of, or as well as, the data
disk, encrypted before they leave. Git mirrors always stay on the data disk.

It doesn't discover what to watch, serve what it kept, or keep issues, pull requests, wikis,
datasets or Spaces. For a model it keeps the `main` branch's revision at each pass; another
branch, or a revision that came and went between passes, isn't kept.

## Architecture

`crates/mirrorwatch` is the binary: `run` (the default) starts the service, `health` is the
container's healthcheck, `test-alert` sends one sample card straight to the webhook, and
`--version` prints the version. Everything else is in
`crates/mirrorwatch_core`:

| Module | Owns |
| --- | --- |
| `config` | `mirrorwatch.toml`: the settings and the watchlist. Unknown keys fail. `dashboard_url`, when set, must be an `http` or `https` URL. |
| `secrets` | `GITHUB_TOKEN`, `HF_TOKEN`, `DISCORD_WEBHOOK_URL`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` and `MIRRORWATCH_ARCHIVE_KEY`, which no log or `Debug` prints. |
| `service` | The loop: a pass every `interval_minutes`, the config read again before each, checks of single items the dashboard asks for in between, a heartbeat every 30 s. |
| `check_requests` | The items the dashboard asked to check now, waiting for the loop, and how the last such checks ended. |
| `heartbeat` | The file `mirrorwatch health` reads, outside the data directory. |
| `archiver` | One pass: the items, `parallel_checks` at a time, availability, what changed, failure counting, alerts. |
| `github_client`, `hugging_face_client` | The REST calls, and what a status code means. |
| `git_mirror` | The bare repository per GitHub repository, and `git` itself. |
| `download`, `blob_store` | Streaming a file to disk while hashing it, and storing it by digest. A stored file the data disk lacks is read from the bucket. |
| `cloud_store` | The S3-compatible bucket: age encryption on the way up and down, keyed object names, multipart uploads, and the archive key. |
| `cloud_sync` | The loop beside the passes that uploads, deletes and copies back stored files until each has the copies `[storage]` asks for, and checks the bucket's copies. |
| `database` | `mirrorwatch.db`: the schema and every query. |
| `availability` | The availability states and which change alerts. |
| `alert_card` | What an alert says, apart from where it goes, and the card for each event. |
| `discord_webhook` | Posting an alert as a Discord card, with retries. |
| `web_api`, `web_settings` | The dashboard's HTTP server: the JSON API, downloads, and the built web UI. |
| `dashboard_query` | The dashboard's read-only queries over `mirrorwatch.db`. |
| `git_reader` | Trees, files, history, diffs and downloads read from a mirror, for the dashboard. |
| `config_file` | Watchlist and settings edits from the dashboard, written back to `mirrorwatch.toml`. |
| `tar_archive` | A `.tar` of stored files, streamed as it's written, for a release's or a model revision's download. |
| `name_lookup` | Whether a name exists on GitHub and on the Hub, for picking the kind of an item being added. |

`crates/mirrorwatch/web` is the dashboard, a React app that Bun builds into the image. Its
`src/api/types.ts` is the API's contract, and lists every route.

Its frame, colors, tables, forms, menus, dialogs and toasts come from
[Pergola](https://github.com/265866/pergola), the React parts the owner's dashboards share. The app
keeps its router, what counts as a problem, and the views only it has: code and
diffs, the panel under a stored file, the compare form and the snapshot timeline. Those are drawn
with Pergola's color names, also inside the shadow root the code viewer draws in. A meaning Pergola
has no color for, an item that is gone, is one color in `src/styles/app.css`.

What a page shows follows three rules:

- An answer is checked against its shape in `src/api/shapes.ts` before anything uses it. A 200 that
  holds something else is a failed read, so the data on screen, the drafts and the time of the last
  update stay. So is one that names another item, folder or file than the page asked for; refs, logs
  and diffs don't say what repository they are from, so they can't be told apart. Fields the page
  doesn't know are ignored, and a state it doesn't know is shown by name.
- What a page shows and reads again goes through Pergola's `usePoll`, in `src/lib/data.ts`. A change
  the service has confirmed shows at once, and a read that began before it no longer counts. A
  question asked once, such as a name lookup, a commit id or a file's text, goes to the API directly.
  A repository's refs are read by their snapshot's name, so they never show under another snapshot.
- Work that someone started, how it ended, and drafts belong to the tab, not to the page, one for each
  thing they are about: a watch, a number, the storage settings, a check. A reload forgets them. Two
  things are given up when their page is left: a finished removal's Undo, and the storage form's
  draft, which asks first.

The service takes an entry or a group of settings whole, and doesn't compare versions. So writes to the
same thing go one after another, and each one first reads what the service holds and changes only its
own part of that. What an earlier write did, also one whose answer was lost, and what another device
changed before that read stays. A change another device makes between that read and the write is lost.

Check now gets a number for its request, and the item's `requested_checks` say how the check that
answered it ended. A pass that had already reached the item doesn't answer it. The service keeps the
last ten for each item in memory, so a restart forgets them along with the requests that waited.

JSON answers go out packed with Brotli or gzip, as the browser accepts. Downloads go out as they're
stored. The overview and the alerts, which an open page reads again and again, carry a tag of their
content, so one that hasn't changed is a 304. The page asks for both at once, before its script has
come.

The build writes two pages. `overview.html` is what `/` gets: the Overview's frame is already in it,
drawn by `scripts/draw.tsx` as it looks before its data comes, so it is on screen before the script
is, and the script takes it over. A short script in the page folds the sidebar before that where
the browser keeps it folded. Every other address gets `index.html`, which starts empty.

`scripts/build.ts` puts everything but the two pages in `assets/`, under names that carry a hash of
the content, and browsers keep those for a year. Pages, scripts and stylesheets have packed copies
beside them where those are smaller. The stylesheet holds only the Pergola styles the app uses.
Fonts are files of their own, so the first paint doesn't wait for them. The Overview is in the
first script, the other pages in a second that comes along behind it, and the code viewer in a
third. A build doesn't keep the files of the one before it. A page left open across an upgrade gets
a 404 for them, and the view that needed one offers a reload.

A pass for a GitHub repository:

1. `GET /repos/{owner}/{repo}`. A 451, a 403 that names a block, or a repository GitHub marks
   `disabled` records the item as taken down, with GitHub's reason and notice link; a 404 as
   gone. Either way the pass moves on: there is nothing to fetch.
2. `git ls-remote` of its branches and tags. When they match the refs the database recorded,
   nothing is fetched. It gets 60 s, since git has no limit of its own on opening a connection
   and curl's is five minutes; past that, git and the helpers it started are killed, and the
   helpers, which mirrorwatch inherits as the container's first process, are waited for, so
   none stays a zombie. The check fails, and the next pass asks again.
3. Otherwise `git fetch` into `refs/incoming/`, a diff against the recorded refs, and one
   `git update-ref --stdin` that keeps each new or moved ref under `refs/snapshots/<UTC time>/`
   and removes `refs/incoming/`. A deleted ref is recorded in the database as a change to nothing;
   its commits stay in the earlier snapshot. A moved ref is recorded as forced when its new commit
   doesn't contain the old one (`git merge-base --is-ancestor`, on the peeled commits). When git
   can't tell, the sync still succeeds: it logs a warning and leaves `forced` unknown, and the
   next pass fills it in. When a sync records forced moves, one force-push alert covering them
   all is queued in the same transaction as the ref changes, with the commits each dropped
   (`git rev-list <old> --not <new>`, counted up to 50).
4. `git lfs fetch --all` for the changed refs, when one of their `.gitattributes` uses LFS. The
   database records the snapshot first, and marks the LFS fetch owed until it succeeds; an owed
   fetch is retried every pass for all refs, without a new snapshot, and fails the check until it
   works.
5. The releases, with the first page's `ETag`, so an unchanged list costs a 304 that GitHub doesn't
   count when the request comes with a token. Once a day the list is read in full, since the
   `ETag` only covers the first page. Each new file is downloaded, checked against GitHub's
   digest, and stored. A file that fails doesn't stop the others; the scan then isn't recorded
   as complete, so the next pass tries again.

A pass for a Hugging Face model reads `/api/models/{id}?blobs=true`. A model marked `disabled`,
or a 403 whose `X-Error-Message` says disabled, is taken down; a 401 or 404 is gone. The Hub also
answers 401 to a rejected token, so a 401 with `HF_TOKEN` set is asked again without it, and a
model that answers then makes the check fail with "the Hub rejected `HF_TOKEN`" instead. When the revision differs from the last complete one, each file the
database doesn't have for it is downloaded from `/resolve/<revision>/<path>` and checked: a large
file against its SHA-256, a small one against its git blob id. A file already stored under that
SHA-256 isn't downloaded again. The revision is marked complete only when every file is kept.

A check that finds the item up and keeps what changed is a success, and sets `last_success_at`,
which alerts quote as the last successful copy. A check that finds it down ends a run of failures
without counting as a copy. Any error fails the check, and the third failure in a row alerts.
The item records when the run of failures began, its first failed check, and clears it at the next
check that doesn't fail. An item already failing when that column was added starts at its last
check: the run began then or earlier, and no earlier failed check was recorded.
A download needs twice its size plus `reserve_gb` free, since compressing it makes a second copy,
and a git fetch needs `reserve_gb` free. In `cloud` mode a downloaded file still lands on the
data disk first and leaves once the sync loop has uploaded it.

The dashboard can also ask to check one item now. The request waits in a set the loop shares. A
running pass drops the request for each item it reaches, since it checks that item anyway; a
request for an item the pass already checked, or one made between passes, is checked as soon as
the pass ends or the loop is waiting. That check counts failures and alerts as a pass does, but
isn't recorded as a pass, so the dashboard's last pass stays the last full one, and it doesn't move
the next pass, whose time is fixed when the last one ends. The dashboard knows it's done by the
item's check time moving. That time is written with the outcome, once the check has ended. Times are
kept to the second, so a requested check that ends in the same second as the one before it waits for
the next.

Alerts go into the `alerts` table first and are sent after each item, oldest first. A network
error, a 5xx or a 429 is tried again, up to four attempts and a minute of waiting for one alert,
honoring Discord's `retry_after`. One that still fails waits, with the alerts after it, for the
next try. One whose card Discord refuses as Invalid Form Body (a 400 with code 50035) waits too,
but the alerts after it still go.

An alert is a card: a severity (critical, warning, recovered or info), a title, a Markdown
description, and fields whose values stay structured as text, code, links and times. The table
keeps them in `severity`, `title`, `description` and `fields` (JSON), and a Markdown summary in
`message`. An alert queued before schema version 5 has only `message`, and is sent as an info card
whose description is that message. Discord gets each card as one Components V2
container laid out as the owner's taproot lays out its alerts: the title and description beside
the logo, a divider, the fields as `**Name** value` lines, and a footer with the alert's time.
Times become Discord's `<t:…>` markup only there; the dashboard formats them itself. With
`dashboard_url` set, an item's card ends with a link to its dashboard page, and a force-push
field links the comparison of the ref before and after.

The dashboard's Alerts page and its badge count alerts newer than a seen marker the service
keeps, the id of the newest alert seen, in the `flags` table. `PUT /api/alerts/seen` only moves it
forward, and never past the newest alert, so every device agrees on what's new.

## Decisions

- **Snapshots of changed refs, not of every ref.** Copying every ref on every change would add
  thousands of refs a day for a repository with many tags. Only the refs that moved are kept, and
  the database's `git_ref_changes` holds the history of each ref, from which the state at any
  snapshot follows. Snapshot names are `YYYYMMDDTHHMMSSZ`, with `-001` and up when two land in
  one second, so they sort in time order.
- **Whether a move was forced is stored, not computed when shown.** The overview, which polls
  every few seconds, names each item's newest force-push from one query, and an item page runs no
  git for it. The sync has the old and new ids at hand, so it records the answer. Moves recorded
  before the `forced` column existed, and any git couldn't judge, are filled in at the start of
  each pass, for every repository, including those taken down or no longer watched. This happens
  in the pass rather than on a page view, since the overview needs the answer even for items
  nobody opened.
- **Each mirror's size is measured after every check.** The pass walks the repository's
  directory after each check that finds a mirror, whether the check succeeded, failed, or found
  the repository down, and stores the bytes on the item, so the overview reads them without
  touching the disk.
- **Fetch into `refs/incoming/`, then keep the diff.** Fetching straight into a snapshot
  namespace would need the changed refs before the fetch, and `ls-remote` can race a push. The
  diff is taken against what the fetch actually brought. A crash between the fetch and the update
  leaves `refs/incoming/`, which the next sync clears, and the database, written after git,
  never names a ref git lacks.
- **The `git` CLI, not a Rust git library.** gitoxide's HTTP transport is blocking and its own
  docs don't call it production-ready, and neither it nor libgit2 fetches Git LFS. The image
  installs Debian's `git` and `git-lfs` through trellis's `packages` answer. Every git command
  runs without the system or user git settings, never prompts, and gets the token through
  `GIT_CONFIG_*` environment variables as an `http.<github>/.extraheader`, so it isn't in the
  process arguments and goes only to the git host. `gc.pruneExpire=never` and the reflog settings
  keep git's own maintenance from deleting anything. That maintenance, which git starts after a
  fetch, runs before the fetch returns (`maintenance.autoDetach=false`): run in the background,
  it would outlive the fetch, and mirrorwatch, the container's first process, would inherit it
  and never reap it, so each fetch left a zombie until the container hit its process limit.
- **A content-addressed store, compressed per file.** Release files and model weights repeat
  across releases and revisions. Storing each by SHA-256 keeps one copy; a live run kept jq's 229
  release files as 212. Each file is compressed with zstd, with long-distance matching, only when
  an 8 MiB sample shrinks below 97% and the whole file below 95%, so archives and installers that
  are already compressed stay as they are. The data disk is ext4, with no compression of its own.
- **Release and model files can live in a bucket; git mirrors can't.** `[storage]` names an
  S3-compatible bucket and a mode: `local` (the default), `both` or `cloud`. On a real install,
  stored files were 333 GB and git mirrors 49 GB, a third of which was one repository, so the files
  are what fills the disk. git can't read a repository from S3: every fetch, force-push check,
  page and download runs git on the whole repository, so a mirror in a bucket would have to be
  downloaded and rebuilt before each, or kept on disk as well, which saves nothing.
  - **Encrypted before it leaves.** Each object is the stored file, compressed or not as the data
    disk holds it, encrypted with [age](https://age-encryption.org) to the archive key in
    `MIRRORWATCH_ARCHIVE_KEY`. The key is an age post-quantum key (`AGE-SECRET-KEY-PQ-1…`), which
    the `age` crate makes by default since 0.13 and marks X25519 legacy; `age` 1.3 and later
    decrypts it by hand. `mirrorwatch archive-key` makes one. The bucket's owner sees sizes and
    times, nothing else.
  - **Names that don't say what's kept.** Release files are public, so an object named by its
    SHA-256 would tell anyone who can list the bucket what's watched. An object is named by an
    HMAC-SHA-256 of the digest, keyed from the archive key, so there's still one secret to back
    up.
  - **A sync loop apart from the passes.** A pass downloads and stores files on the data disk as
    before, and records them. The sync loop then works through the `blobs` table in 10-minute
    rounds, reading the configuration again before each, so a change of mode takes effect within
    one. It uploads what the bucket lacks (`both`, `cloud`), deletes the data disk's copy once the
    bucket's is confirmed (`cloud`), and copies back what the data disk lacks (`both`, `local`),
    when `reserve_gb` allows. An upload is confirmed when the object's size afterwards is what
    was sent; only then is it recorded. The data disk's copy goes only when the upload is
    recorded, the object is still that size, the copy reads back as the recorded SHA-256, and
    `mirrorwatch.toml`, read again right then, still asks for `cloud` with the same bucket. That
    last read and the delete hold a lock a dashboard save also holds, so a save that leaves
    `cloud` or clears the bucket is never missed by a delete already under way. A file whose
    encoding on the data disk disagrees with its row isn't uploaded. A copy back is checked
    against the file's SHA-256 before it moves into place. `cloud-tmp/`, where copies back and
    the database copy are written, is emptied when the service starts.
  - **Checks of the bucket's copies.** Once a day the loop uploads the database copy, then lists
    the bucket and compares each object's size with the recorded one, and every hour it downloads
    the copy checked longest ago and checks its SHA-256. A copy that's missing or doesn't match is
    forgotten, so the data disk's copy goes up again. When the data disk has none, it's forgotten
    only if the bucket holds the database copy, since a missing object alone can mean a wrong or
    unreachable bucket, which any 404 looks like; then a critical alert says so, and the next full
    release scan downloads a release file again while GitHub still has it. A listing that finds
    more than 10 objects missing, and more than half of them, forgets none and fails instead. Three failed
    rounds in a row alert once, and the next round that works sends a recovered alert. Those
    alerts are sent with the next item a pass checks.
  - **The settings that name objects are pinned.** Once a file is uploaded, the endpoint, bucket,
    prefix and archive key are recorded in the `cloud_target` flag. A round, or a dashboard save,
    that would change them fails with the values to set back, since the uploaded objects couldn't
    be found or read otherwise. Clearing the bucket, on the dashboard or in the file, is allowed
    once the data disk holds every file again, and forgets the uploads; the objects stay in the
    bucket. With files only the bucket holds, a round with no bucket set fails and says so.
  - **A copy of the database.** In `cloud` mode the database is the only map from a release to
    its objects, so once a day, before the listing, a consistent copy (`VACUUM INTO`) goes up
    encrypted as `<prefix>/mirrorwatch.db.age`.
  - **The dashboard edits the settings, not the secrets.** The dashboard has no login, so the S3
    keys and the archive key stay in the environment, and it shows only whether each is set, and
    the archive key's id: the first 16 hex digits of the SHA-256 of its public half. A save
    builds the client from the new settings and uploads, reads back and deletes a small encrypted
    object first, so settings that don't work aren't written.
  - **`object_store`, not plain HTTP calls.** S3 needs SigV4 request signing and multipart uploads
    for files past 5 GB, with retries, which is far more than the few `reqwest` calls each site
    needs. Apache Arrow's `object_store` does both on the `reqwest` and TLS stack the service
    already uses. Uploads go up in 16 MiB parts, one part in flight, so an upload holds at most
    three parts, 48 MiB, and `upload_mbps` paces them.
- **SQLite.** One file, no server, readable while the service runs (WAL mode), and enough for a
  dashboard to come.
- **Plain HTTP calls, not the sites' crates.** `octocrab` drops the `block` object of a 451, which
  holds the notice link, and returns no `ETag` for releases. `hf-hub` 1.0.0 drops the LFS digest of
  tree entries. Each needed call is a few lines with `reqwest`.
- **A heartbeat file, and no configuration in the healthcheck.** `mirrorwatch health` reads the
  time the service last wrote to `/tmp/mirrorwatch.heartbeat`, or the file
  `MIRRORWATCH_HEARTBEAT` names, rather than asking the dashboard, so a stuck pass loop shows
  even while the server answers. It reads no
  configuration: a broken `mirrorwatch.toml` is something the running service rides out on its last
  good settings, and a healthcheck that failed on it would have the container killed and then
  refused at start.
- **Alerts on changes only.** An item that stays down, or keeps failing, alerts once. Failures
  alert at the third in a row, so one network error doesn't page anyone. An availability change
  and its alert are written in one transaction, so a crash can't record one without the other,
  and so are a sync's ref changes and its force-push alert. A force-push alerts only from the sync
  that sees it: a move filled in later, as one recorded before `forced` existed, never alerts.
- **Alerts are stored as cards, not as Discord text.** The dashboard shows the same alerts, and
  Discord's markup, such as `<t:…>` times, would show there as code. Storing the parts lets each
  side render its own, and a future channel can too.
- **The logo is fetched by URL.** Discord reads the avatar and the thumbnail from
  `crates/mirrorwatch_core/assets/mirrorwatch.png` on `main` at GitHub, so alerts need no upload
  and work from a server only the tailnet reaches. `crates/mirrorwatch/web/scripts/render-logo.tsx`
  renders it from the dashboard's `IconMark`, and a test fails when the mark changes without a new
  render. The file must not move: posted messages keep pointing at it.
- **One item at a time unless `parallel_checks` says more.** A pass starts the items in the
  watchlist's order and keeps up to `parallel_checks` of them, 1 to 16, in progress; it defaults
  to 1, as GitHub asks clients to send requests one at a time. Checking one at a time made a pass
  over a few hundred repositories take 6 to 8 minutes, and the first pass after adding many,
  which downloads all their releases, overran a 30-minute interval. GitHub's limits allow it: a
  pass costs about one counted request per repository against the 5,000 an hour per token, and
  16 at once is far below the 100 in flight. GitHub also allows 900 requests to its API a minute,
  which 16 fast checks could pass, so each request a pass makes waits until 100 ms after the last,
  600 a minute at most; checked one at a time, requests are already further apart. A 403 that
  gives a `Retry-After`, GitHub's answer when a limit on requests at once or per minute is hit,
  is waited out as a spent rate limit is. Checks at once share three things, each made safe:
  - Alerts are sent by one check at a time, so two that end together don't send one twice.
  - A download holds room on the disk, twice its size, until it's stored, and another download
    counts that room as used, so downloads at once can't together eat into `reserve_gb`.
  - Every write transaction starts with `BEGIN IMMEDIATE`, taking SQLite's write lock at once.
    A plain `BEGIN` that read before writing fails at once, rather than waiting, when another
    connection wrote in between.

  A large model download still holds one of the places until it finishes, and a stopped
  download starts over at the next pass.
- **The dashboard runs in the same process and has no login.** It reads the same database and
  mirrors the passes write, so it needs no copy of either, and it can wake the pass loop for "Run
  now" and after an item is added. The deploy kit publishes it only on the host's Tailscale
  address, the access control the owner's other services use. Without a login, three attacks reach
  it through the owner's own browser, and the server blocks each:
  - A page on another site sending a change: every change must carry `X-Mirrorwatch: 1` and a
    JSON body, which a cross-site form or `fetch` can't send without a CORS preflight, and the
    server answers none.
  - A page on another site framing the dashboard to trick a click: every answer carries
    `X-Frame-Options: DENY` and `Content-Security-Policy: frame-ancestors 'none'`.
  - DNS rebinding, where another site's name is pointed at this address: the server answers only
    a `Host` that is an IP address, `localhost`, a one-label name, a `*.ts.net` name, or one in
    `MIRRORWATCH_ALLOWED_HOSTS`.
- **The watchlist stays in `mirrorwatch.toml`.** The dashboard edits the file with `toml_edit`,
  which keeps its comments and layout, checks the result as the service would read it, and
  replaces the file whole. The owner can still edit it by hand, and a backup of the file is a
  backup of the watchlist. The container mounts the config directory writable for this.
- **Browsing reads git directly.** Trees, files, history and diffs come from `git ls-tree`,
  `git cat-file`, `git log` and `git diff` on the mirror, with object ids and paths checked before
  git sees them. A history filtered by path reads the path literally, never as a pattern. A
  comparison lists, beside the diff, up to 50 commits only each side has, such as those a
  force-push dropped. A short commit id resolves only from 4 to 40 hex digits, and only to a
  commit; one git can't choose for is refused rather than guessed. An item page gives each changed
  ref what it named before and whether it was forced, both from the database, so a page view
  runs no git; a move whose `forced` is still unknown shows as not forced.
  Text is cut at 1 MiB, diffs at 2 MiB, and listings at 16 MiB. Downloads stream
  from git (`cat-file`, `archive`, `bundle`) or the blob store, decompressed on the way, so none
  is held in memory; when git fails partway, the download breaks rather than ending short. Each
  mirror's `info/attributes` turns off `export-ignore` and `export-subst`, so a repository can't
  hide or rewrite files in its own `.tar.gz` download.
- **A release or a model revision downloads as one `.tar`.** The `tar` crate writes it on a
  blocking thread, a few 64 KiB chunks ahead of the client, from the blob store, decompressed on
  the way. Each file must be the size the database recorded: one shorter or longer, or one that
  can't be read, breaks the download rather than leaving a short or corrupt archive. Release files
  keep their names and model files their repository paths. A model's paths come from the Hub, so
  a path that could leave the directory the archive is unpacked in (`..`, a leading `/`, a `\`
  or a `:`) is left out with a warning, and the rest still download. A revision not yet kept in
  full downloads as the files kept so far, the same set its page lists, rather than being refused:
  for a model taken down partway, those files are all there will be.
- **Name lookups ask the sites, a little.** When an item is added, the dashboard asks GitHub and
  the Hub at once whether the name exists there, each for at most 5 s, with the service's tokens.
  A taken-down repository or a disabled model counts as found. A timeout, rate limit or error
  answer is unknown and is asked again next time; a found or missing answer is remembered for 10
  minutes, so typing a name doesn't spend the GitHub requests the passes need.
