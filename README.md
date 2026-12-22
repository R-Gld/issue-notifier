# issue-notifier

Mirrors the activity of GitHub issues into kChat channels: **one thread per issue**, with a root post kept up to date (status, type, labels, assignees, linked PRs) and a reply for each notable event. One bot can follow several repositories, each posting into its own channel or sharing a channel with others.

kChat is built on Mattermost and this service only uses the Mattermost API v4, so it should work with any Mattermost server as well. It has only been tested against kChat. Messages are available in English and French, per repository.

> [!IMPORTANT]
> **This is an independent personal project.** It is not affiliated with, endorsed by, sponsored by or supported by Infomaniak Network SA, and it is not an Infomaniak product. "Infomaniak" and "kChat" are trademarks of their respective owners and are mentioned only to describe compatibility. GitHub and Mattermost are likewise trademarks of their respective owners.
>
> The software is provided "as is", without warranty of any kind. Use it at your own risk.

## How it works

- GitHub sends webhooks (`issues`, `issue_comment`, `pull_request`) to `POST /webhook`. The HMAC signature is verified, duplicate deliveries are ignored, and events of repositories missing from `config.yml` are dropped.
- On the first event about an issue, the bot creates its thread. It then edits the root post in place and posts a reply when the event is enabled in `config.yml`.
- **History**: a new thread first receives every past comment and event of the issue, in order and dated, without mentioning anyone. If posting fails midway, it resumes where it stopped. This also applies to old closed issues that get a comment long after the service was installed.
- **Mentions**: the assignee is mentioned once, in the reply announcing the assignment (even a self-assignment). Being mentioned makes them follow the thread, so later replies reach them through the Threads view without any extra ping. A thread created for an already assigned issue mentions the assignee in its root post. Only users listed in the `team` mapping can be mentioned.
- **Linked PRs**: `#N`, `fixes #N`, `owner/repo#N` or the issue URL in a PR title or body. A PR can link issues of any configured repository; it then shows as `name#N`. At most 10 references are followed per PR, so a PR listing hundreds of issues cannot flood the channel: those after a closing keyword (`fixes`, `closes`, `resolves`…) first, so a release PR citing the PRs it ships still links the issues it closes. The numbers ignored are listed in a warning. PRs linked only from GitHub's "Development" sidebar are picked up by the daily reconcile.
- **Reconcile**: at startup, then on its schedule (daily at 06:00 Europe/Zurich by default), repository by repository. It creates missing threads for open issues, refreshes root posts, finishes interrupted history replays, and **catches up**: what happened since its previous run and was not already posted (by a webhook, a lost delivery, or while the service was down) is posted as dated replies: comments, assignments, closings, reopenings, and PRs linked, merged or closed. Every reply is posted once, whichever source reports it first. The very first run only sets the starting point, so adding the service never floods a channel with old activity.
- If a root post is deleted in the chat, the thread is recreated on the next event.
- **Transfers**: a thread whose issue moves away is marked ➡️. If the destination repository is configured too, the issue gets a new thread in that repository's channel.

### Rendering rules

- Root post: the title as a `####` heading linking to the issue, followed by the status, type, labels, assignees, author and linked PRs. In a channel shared by several repositories, the title names the repository (`gadgets#12` instead of `#12`).
- **No links in replies**: kChat shows a preview of the last link of every post, which would clutter threads. Users are rendered in **bold** without a link, and URLs in comment excerpts are wrapped in backticks. Images become `🖼️ `url``.
- **No accidental mentions**: every `@` coming from GitHub (comments, titles, labels) is neutralized with an invisible character. Only the bot creates mentions.

## Requirements

- Docker with the Compose plugin.
- A public HTTPS endpoint reachable by GitHub, e.g. behind a reverse proxy. An Apache example is provided.
- Optional: admin rights on the GitHub repositories (or the organization), to create the webhooks. Without webhooks, see [Running without webhooks](#running-without-webhooks).
- A kChat/Mattermost bot account added to every target channel.

## Installation

The image is published to GitHub Container Registry as `ghcr.io/r-gld/issue-notifier`:

| Tag | Content |
|---|---|
| `latest`, `1.2.3`, `1.2` | Releases (git tags `v*`) |
| `main` | Last commit of `main` that passed the tests |
| `sha-<commit>` | A given commit |

### With the prebuilt image

Nothing to clone. In a directory of your choice, for example `/opt/issue-notifier`, create these three files:

**`compose.yml`**

```yaml
services:
  issue-notifier:
    image: ghcr.io/r-gld/issue-notifier:${IMAGE_TAG:-latest}
    restart: unless-stopped
    env_file: .env
    environment:
      CONFIG_PATH: /app/config.yml
      DB_PATH: /app/data/issue-notifier.db
    ports:
      - "127.0.0.1:3080:3000"
    volumes:
      - ./config.yml:/app/config.yml:ro
      - data:/app/data
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"

volumes:
  data:
```

**`config.yml`**: start from [`config.example.yml`](config.example.yml), see [Configuration](#configuration).

**`.env`** (`chmod 600 .env`): see [`.env.example`](.env.example).

```sh
docker compose pull
docker compose up -d
docker compose logs -f
```

Set `IMAGE_TAG` (in `.env` or the shell) to pin a version, e.g. `IMAGE_TAG=1.0.0`.

### From source

```sh
git clone https://github.com/R-Gld/issue-notifier.git && cd issue-notifier
cp config.example.yml config.yml && cp .env.example .env && chmod 600 .env
# edit config.yml and .env
docker compose up -d --build
```

The repository's `compose.yml` is the same as above, plus `build: .`.

## Setup

1. **Chat bot**: create a bot account (Integrations → Bot accounts), add it to each channel and copy its token.
2. **Configuration** (`config.yml`): set `kchat.url`, the default `kchat.team`, the `repos` list and the `team` mapping (GitHub login → chat username). See [Configuration](#configuration), and [Finding the kChat values](#finding-the-kchat-values) to read them from a kSuite URL.
3. **Secrets** (`.env`):
   - `KCHAT_TOKEN`: the bot token.
   - `GITHUB_WEBHOOK_SECRET`: a random value, e.g. `openssl rand -hex 32`. Leave it empty to run without webhooks.
   - `GITHUB_TOKEN`: for public repositories, a classic token with no scope or a fine-grained token with read-only access to public repositories. For **private repositories** it is required: a fine-grained token with read-only *Issues*, *Pull requests* and *Metadata* permissions on those repositories, plus *Checks* and *Commit statuses* for the [failed CI reaction](#pull-request-follow-up) (or a classic token with the `repo` scope). Without a token, the GitHub API limit is 60 requests per hour, which the history replay exhausts quickly, and duplicate resolution ("Doublon de #N") is disabled. **Write down its expiry date**: an expired token only shows up in the logs.

     GitHub's limit (5,000 requests per hour) belongs to the **account**, shared by all its tokens: a token of your own account shares it with your own use of GitHub (CLI, IDE…). For a separate limit, use a token of a dedicated (machine) account. The bot keeps GitHub's answers with their ETag, in its database, and asks again only whether they changed: an unchanged answer (304) does not count on the limit, which spares most of the hourly follow-up. Each hour, the logs tell how many requests were sent and how many counted (`GitHub REST requests in the last hour`).
4. **Start**: see [Installation](#installation). The service checks every channel at startup and exits if one cannot be found. On first start, a thread is created for every open issue. It listens on `127.0.0.1:3080`.
5. **Reverse proxy** (Apache example, as root):
   ```sh
   cp deploy/apache-vhost.conf /etc/apache2/sites-available/gh-issues.conf
   # edit ServerName and the certificate paths
   a2enmod ssl proxy proxy_http headers
   a2ensite gh-issues && apachectl configtest && systemctl reload apache2
   ```
   Only `/webhook`, `/health` and, for the [PR status command](#pr-status-command), `/kchat/command` need to be exposed.
6. **GitHub webhook**: one per repository (Settings → Webhooks → Add webhook), or a single organization webhook (organization Settings → Webhooks). All of them use the same URL and secret.
   - Payload URL: `https://<your-host>/webhook`
   - Content type: `application/json`
   - Secret: the value of `GITHUB_WEBHOOK_SECRET`
   - Events: *Let me select individual events* → **Issues**, **Issue comments**, **Pull requests** (and **Pull request reviews**, **Check suites** and **Check runs** for the [pull request follow-up](#pull-request-follow-up))

   GitHub sends a ping right away; it shows up in the logs as `webhook ping received`.

## Configuration

`config.yml` (see `config.example.yml`):

```yaml
locale: en                          # en (default) or fr
icons: github                       # github (default) or emoji, see GitHub icons below
kchat:
  url: https://chat.example.com     # API host, without /api/v4
  team: my-team                     # default team of the channels
repos:
  - repo: my-org/widgets
    channel: widgets-issues
  - repo: my-org/gadgets            # two repositories, one channel:
    channel: hardware-issues        # titles read gadgets#12 / gizmos#12
  - repo: my-org/gizmos
    channel: hardware-issues
    kchatTeam: other-team           # optional: channel of another team
    locale: fr                      # optional: language of this repository's threads
    events: { labeled: true }       # optional: overrides the defaults below
team:                               # GitHub login → chat username, for every repository
  octocat: octo.cat
events: { renamed: false }          # default reply events (see config.example.yml)
```

### GitHub icons

With `icons: github`, statuses show GitHub's own octicons (issue opened, closed, not planned, merged PR…) instead of standard emojis. They are custom emojis named `gh-issue-opened`, `gh-git-merge`… (images in `assets/emojis/`). At startup the bot creates those missing from the chat server, which needs custom emojis enabled and the bot allowed to create them. If any of them can be neither found nor created (no permission, kChat emoji quota reached: 19 are needed), every status keeps its standard emoji, with a warning in the logs; the next startup tries again. When kChat cannot be reached or fails while they are checked (network down, outage), the bot exits instead, and Docker starts it again until kChat answers: it never runs with standard emojis because of an outage.

### Issue statuses

Open issues show their GitHub [issue status](https://docs.github.com/en/issues/tracking-your-work-with-issues/learning-about-issues/about-issue-statuses) in the root post: Backlog, Todo, In progress or In review (`Open (in progress)`), each with its icon (Backlog, the default, keeps the usual open icon); issues without one stay `Open`. Status changes only update the root post, they post no reply: GitHub changes most of them on its own, on events the thread already reports (assignment, linked PR). Done, Not planned and Duplicate are close reasons, shown as before. Webhooks report changes right away (the `status_changed` action of the Issues event, already subscribed to); otherwise the reconcile refreshes every open issue. The three other status icons are drawn after GitHub's, they are not octicons.

Switching icons edits every root post at the next startup, closed issues included (an edit, no notification). Replies already posted keep their old icons.

### Pull request follow-up

In channels where people announce their pull requests by hand, the bot can follow them up. Off by default; turn it on with:

```yaml
pullRequests:
  channels:
    - channel: desktop-prs          # or just its name
      repos: [my-org/desktop]       # the repositories it announces (default: those under repos)
      # kchatTeam, locale: as for repositories
  remindAfterDays: 5                # business days without progress before 🆙 (default 5)
  cron: "0 9-17 * * 1-5"            # when reminders may be posted (default: hourly, office hours)
  lookbackDays: 30                  # how far back the first scan reads (default 30)
```

- **Announcements**: any root post with a link `https://github.com/<owner>/<repo>/pull/<n>`, from anyone but the bot. A post linking to several PRs (say "follows up on your PR …") announces the poster's own: the first whose GitHub author is them (by `team`), else the first link. Only links to the channel's `repos` count, by default the repositories configured under `repos` for issues: others are ignored, and those followed before are dropped. Never any PR `GITHUB_TOKEN` can read: anyone in the channel could otherwise learn the state, reviewers and title of PRs in repositories they cannot see. `repos` also tells where to look for PRs [not announced yet](#pr-status-command). The people it `@mentions` are taken as the reviewers asked. Edited announcements are reread, deleted ones forgotten; at startup, every announcement still followed is reread too, so one read by an older version follows what the current one reads. The bot must be a **member of the channel**, private or not, to read it and react.
- **Reactions** on the announcement show where reviews stand: reviewed (comments only), changes requested or approved (one change request outweighs approvals; each reviewer counts by their last verdict), then a conflict with the base branch and a failed CI, then merged or closed. With `icons: github` they are custom emojis (`reviewed`, `gh-pr-changes-requested`, `gh-pr-approved`, `gh-conflict`, `gh-ci-failed`, `gh-git-merge`, `gh-git-pull-request-closed`); with standard emojis 👀 ✏️ ✅ ⚠️ ❌ 🟣 🔴. `reviewed` is not prefixed: a `reviewed` emoji the team already uses is reused as is, so the bot's reaction adds to it instead of showing a look-alike next to it. Any of these emojis deleted later is created again, from its shipped image, the next time the bot reacts with it. The bot only removes its own reactions.
- **Conflict and CI**: `gh-conflict` stays while GitHub says the PR cannot be merged into its base branch as is (it works it out in the background: until it knows, the reaction stays as it was). `gh-ci-failed` stays while a check (GitHub Actions, apps) or a commit status (other CIs) failed on the PR's last commit, each check by its last run; a cancelled run does not count, as it was mostly superseded by a newer push. Both go away once fixed, and neither shows on drafts. A token that may not read checks and statuses counts as nothing failed, with one warning in the logs.
- **Thread replies**: each approval (`✅ Approved by **alice**`), auto-merge being turned on (`⏩ Auto-merge enabled by **bob**`), then the merge or closing (`Merged by **bob**`), is also posted in the announcement's thread, mentioning nobody: the thread tells the PR's story. A review asked again (GitHub's 🔄 "Re-request review") of someone who already reviewed mentions them right away, when they are in `team` (`🔁 @alice, **bob** asks for your review again`), without waiting for the reminder; first requests are what the announcement is for. Only what happens after the announcement is posted, and after the bot started following it: the first scan, and announcements followed before this existed, post nothing of the past. Comments and change requests only show as reactions.
- **🆙**: when the PR has waited `remindAfterDays` business days (weekends skipped), the bot replies 🆙 in the announcement's thread, mentioning whoever it waits on, then again every `remindAfterDays` while nothing moves:
  - not reviewed yet: the people the announcement mentions, plus requested GitHub reviewers listed in `team`;
  - reviewed: the author (their `team` name, or whoever announced the PR), to address comments or merge once approved;
  - the author pushed new commits, answered or requested a review since: the reviewers again. Rebases (force-pushes of rewritten commits, which keep their author date) and merges of the base branch do not count.

  Drafts get neither reminders nor review reactions (those already put are removed): a PR announced as a draft starts waiting when it is marked ready for review. Merged and closed PRs are no longer followed.
- Reactions and thread replies are refreshed on the schedule and right away on `pull_request` webhooks (merge, closing, pushes…) when a job fails (**Check runs** event: the ❌ shows without waiting for the rest of the workflow) and when a workflow completes (**Check suites** event: the ❌ goes away once all is green again). PRs from forks only on the schedule. A conflict caused by another PR merged into the base branch shows at the next scheduled run. A review only reaches the bot through the **Pull request reviews** webhook event: tick it, or approvals wait for the next scheduled run (office hours only). A restart only refreshes reactions: reminders wait for the schedule, so none is posted at night.

#### PR status command

A slash command, for instance `/pr-status`, sends whoever types it a direct message listing the followed PRs (announced in the `pullRequests` channels, still open):

- **To review**: those waiting on them as a reviewer (asked in the announcement, or requested on GitHub and listed in `team`), with how long they have waited;
- **Yours**: their own (by `team`, or as the announcer), with where each stands: waiting for a review, comments to address, approved and ready to merge (or to fix before merging, when it conflicts or its CI failed), draft.

A conflict with the base branch and a failed CI show on the PR's line (`⚠️ en conflit`, `❌ CI en échec`). Waits are counted in business days by date: waiting since Friday is 2 business days on Tuesday, whatever the time; since today on the day it started. The 🆙 keeps counting whole days from the time it started, never pinging early.

It takes one optional argument:

| Command | Direct message |
|---|---|
| `/pr-status` | your PRs, as above |
| `/pr-status @someone` | the same for someone else, in the third person (an unknown username says so) |
| `/pr-status team` (or `équipe`, `all`, `tous`) | every followed PR, by whom it waits on: reviewers (with who), authors (with who), then drafts |
| `/pr-status stats` | your [statistics](#monthly-report), this month so far against the last: your PRs merged, how long they waited for a first review and until merged, your reviews and your share of the team's |
| `/pr-status recap on` (or `off`) | none: turns your [morning recap](#morning-recap) on or off; `/pr-status recap` tells whether it is on |

Anything else gets the usage, only to whoever typed it. GitHub is asked about 8 PRs at a time.

Every view ends with the open PRs **not announced yet**, drafts included, when there are any: one's own, or everyone's in the team view. They are looked for in the repositories announced in the PR channels, among those opened since the oldest announcement the follow-up knows (an older one may have been announced before it started).

When GitHub's rate limit is reached, the direct message says so, with the time requests are allowed again.

#### Morning recap

Whoever types `/pr-status recap on` gets their status by direct message on business-day mornings (`pullRequests.recapCron`, default `0 9 * * 1-5`, in `reconcile.timezone`), ending with how to stop it (`/pr-status recap off`). Nobody gets it without asking.

- Only when something waits on them: a PR to review, one of theirs with comments to address or ready to merge, or one not announced yet. Otherwise nothing is sent.
- Not while they are away: a **scheduled absence** in their kChat status (the holidays one sets in kChat, until its end) or **out of office**. They find their status with `/pr-status` when back.
- Once a day. A restart does not send it: a recap missed because the bot was down at 9:00 is skipped. Someone no longer on kChat (deleted or deactivated) is unsubscribed.

#### Monthly report

On the first business day of each month at 9:00 (reconcile timezone), each PR channel gets the past month's statistics, against the month before:

```
#### 📊 Pull requests in November
| | November | October |
|---|---|---|
| Merged | 103 ↑ | 96 |
| Closed without merge | 1 ↓ | 5 |
| Reviews | 218 ↑ | 165 |
| First review (median) | 0.2 d ↓ | 0.3 d |
| First review (slow cases) | 2.6 d ↑ | 1.9 d |
| Reviewed within a day | 71 % ↓ | 76 % |
| Until merged (median) | 0.9 d = | 0.9 d |
| Until merged (slow cases) | 4.0 d = | 4.0 d |
| 🆙 posted | 3 ↓ | 5 |
```

- Over the PRs announced in the channel only, durations in business days (24 hours, weekends excluded) from the announcement, or from leaving draft when later; "slow cases" are the 90th percentile: one PR out of ten waits longer.
- Nobody is named: individual figures only go to each person, with `/pr-status stats`.
- Posted once per month and channel; a restart that day after 9:00 posts a missed one. Turn it off with `pullRequests.monthlyReport: false`.

Each PR links to GitHub, with where it stands, who is to review it when it waits on reviewers, and a link to its announcement's thread in kChat on a line under it. Their emojis default to the PR icon of the icon set and 💬; set your own (custom emojis as `:name:`) with:

```yaml
pullRequests:
  statusIcons:
    pr: ":github_better:"
    thread: ":kchat-logo:"
```

The longest waiting come first; with nothing to show, the message says so. The command answers right away, only to them, that the status is in their direct messages: it asks GitHub about each PR, which may take longer than kChat waits for an answer.

To set it up:

1. In kChat, **Integrations → Slash commands → Add**: trigger word `pr-status`, request URL `https://<your-host>/kchat/command`, method **POST**, autocomplete on if you like. Copy the token it shows.
2. Put the token in `.env` as `KCHAT_COMMAND_TOKEN`, and restart. For aliases (say `/desktop-pr-status` as well), add a command per trigger word, same URL, and list their tokens, comma-separated: `KCHAT_COMMAND_TOKEN=token1,token2`. They all do the same.
3. Expose `/kchat/command` in the reverse proxy (see `deploy/apache-vhost.conf`).

To follow PRs of repositories without issue threads, list them in the channel's `repos`. Each sync costs two GitHub requests per followed PR, free when the PR did not change (see `GITHUB_TOKEN`).

### Alerts

To be told when something goes wrong, list kChat usernames under `alerts`:

```yaml
alerts:
  notify: [jane.doe]
  level: error # or warn: warnings too
```

Each error the bot logs (kChat or GitHub unreachable, a channel it cannot read, a failed reconcile or PR sync, GitHub icons falling back to standard emojis, a crash…) is sent to them in a direct message, with its details: `🚨 **issue-notifier**: cannot resolve kChat channel`, when it happened, and the logged fields. With `level: warn`, warnings are sent too (retries, renamed repositories…): noisier.

- At most one message per problem an hour: the next one says how many times it happened since (`3 times, from 22/12 04:37 to 22/12 04:57`).
- Kept in the database until sent. An alert raised while kChat is down, or right before the bot exits (a startup that cannot reach kChat, a crash), is sent once kChat answers again, by the same run (it tries every 5 minutes) or the next one.
- They are also told when a new version runs, once the bot has started for good: `🚀 **issue-notifier**: updated from 1.13.1 to **1.14.0** · release notes`. Only released images say so (CI passes the tag's version to the image); a restart on the same version, a local run or a branch build say nothing.
- The bot cannot tell about being down altogether (server off, container stopped): watch `/health` with an uptime monitor for that.

### Running without webhooks

Webhooks are optional. Leave `GITHUB_WEBHOOK_SECRET` empty: `/webhook` is then disabled and the reconcile alone reports activity, with a delay of up to its period. Run it more often, for instance hourly:

```yaml
reconcile:
  cron: "0 * * * *"
```

Each run costs about two GitHub requests per repository, plus a few per issue updated since the previous run, plus one per open issue about once a day (to find PRs linked from GitHub's sidebar). Set `GITHUB_TOKEN`: without it, GitHub allows 60 requests per hour.

Webhooks and the reconcile also work together: webhooks post right away, and the reconcile posts what they missed.

### Finding the kChat values

kChat is opened through the kSuite, whose URLs do not show the API host. Take the URL of the target channel in the kSuite:

```
https://ksuite.infomaniak.com/123456/kchat/my-team/channels/github-issues
                              └─┬──┘       └──┬──┘          └─────┬─────┘
                          kSuite id       team             channel
```

and derive:

| Setting | Value | Rule |
|---|---|---|
| `kchat.url` | `https://my-team.kchat.infomaniak.com` | `https://<team>.kchat.infomaniak.com` |
| `kchat.team` (or `kchatTeam`) | `my-team` | the segment after `/kchat/` |
| `channel` | `github-issues` | the segment after `/channels/` |

The kSuite id is not needed. Check the host with `curl https://my-team.kchat.infomaniak.com/api/v4/system/ping`: the answer contains `"status":"OK"`. On a plain Mattermost server, `kchat.url` is the server URL and the team and channel come from `https://<server>/<team>/channels/<channel>`.

A repository posts into exactly one channel. Data written before multi-repository support belongs to the first repository of the list.

## Operations

- Change the configuration: edit `config.yml`, then `docker compose restart`.
- Update: `docker compose pull && docker compose up -d` (prebuilt image), or `git pull && docker compose up -d --build` (from source).
- Health check: `curl https://<your-host>/health`.
- State (issue → thread mapping, linked PRs, history progress) lives in the `data` Docker volume.
- **Adding a repository**: add it to `repos`, add the bot to its channel, create its webhook (if webhooks are used), then `docker compose restart`. Its open issues get threads right away, each with its whole history: adding many repositories at once posts a lot into their channels.
- **Moving a repository to another channel**: change its `channel` and restart. Its threads are recreated in the new channel, with their history: open issues right away, others on their next event. Old threads stay where they are; other repositories are not affected.
- **Renaming a repository** (or moving it to another owner) on GitHub: nothing to do right away. The service recognises it by GitHub's id, at startup or on its next webhook, and its threads follow the new name; a warning asks to update its name in `config.yml` (until then, each startup follows GitHub's redirect).
- **Removing a repository**: remove it from `repos` and delete its webhook. Its threads stay in the channel and are no longer updated.
- Logs: `docker compose logs -f`, rotated at 3 × 10 MB. Set `DEBUG=1` in `.env` for debug logs.
- Bot avatar: `deploy/bot-avatar.png` (the GitHub mark on an opaque white background, readable in light and dark themes). A bot cannot change its own picture; set it from the bot owner's account (Integrations → Bot accounts → edit the bot).

### Translations

Messages live in `src/i18n.ts`, one dictionary per language. To add a language, add a dictionary to `MESSAGES` and its code to `LOCALES`; the type checker and `test/i18n.test.ts` make sure no message is missing. Logs stay in English.

## Releases

CI (`.github/workflows/ci.yml`) runs the typecheck and the tests with coverage on every push and pull request. On `main`, it then publishes the image as `main` and `sha-<commit>`. To release, tag the commit and push the tag:

```sh
git tag -s v1.2.3 -m v1.2.3 && git push origin v1.2.3
```

CI publishes `1.2.3`, `1.2` and `latest`, then creates the GitHub release with notes listing the pull requests merged since the previous one (a release written by hand beforehand is kept). Pull requests only check that the image builds.

## Development

```sh
nvm use          # Node 22
npm install
npm test         # vitest
npm run test:coverage   # fails below the coverage thresholds
npm run typecheck
npm run dev      # needs a config.yml and the variables of .env
```
