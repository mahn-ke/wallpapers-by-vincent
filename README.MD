# Immich Random Album Image Server

A minimal Node.js Express server that fetches a random image from an Immich album, smart-crops it to the requested aspect ratio, and serves it at [wallpapers.by.vincent.mahn.ke](https://wallpapers.by.vincent.mahn.ke).

## Android setup

1. Download [Automate](https://play.google.com/store/apps/details?id=com.llamalab.automate)
2. Use the following blocks:  
  <img width="594" height="1300" alt="Image" src="https://github.com/user-attachments/assets/e280d1d2-5afd-4ca6-b4c8-0ba16cd4ceb0" />  

3. Set the delay to your intended duration
4. Get your screen height and width
5. Set Request URL to `https://wallpapers.by.vincent.mahn.ke/?height=<height>&width=<height>&token=<height>
6. Optionally set darken to 0-100 to set the opacity of the image (75 works well)
7. Set `Save resposne` to `Save to file` and save it into any directory ending in `.png`
8. Run the flow once to create the file
9. Set `Wallpaper image set` to the newly created file

## Configuration

- API base: `https://photos.by.vincent.mahn.ke` (configured in code)
- Set the following either in code (src/server.js) or via environment variables:
  - `IMMICH_BASE_URL` - Immich server base URL with no trailing slash
  - `IMMICH_API_KEY` – Immich API key
  - `IMMICH_ALBUM_ID` – Album ID to sample from
  - `APP_ACCESS_TOKEN` (optional) – if set, requests must include `token=...` matching this value
  - `DATA_DIR` – where the SQLite database (break rules, URL presets, admin sessions) lives; a named volume in `docker-compose.yml`
  - `OAUTH_URL`, `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET`, `APP_BASE_URL` – the admin page's Keycloak client (repository secrets from [mahn-ke/repos](https://github.com/mahn-ke/repos), `oauth_clients`). Without them `/admin` answers 503 and the images keep working.
  - `ADMIN_ROLE_CLIENT` / `ADMIN_ROLE` (optional, default `realm-management` / `manage-users`) – the client role an account needs for `/admin`
  - `URL_PRESETS` (optional, JSON `[{"label": "...", "query": "width=...&height=..."}]`, without token) – the client URLs listed on `/admin`, imported on the first start. A `date` parameter is replaced with today's date.
  - `WORKDAYS_ONLY_SINCE`, `WEEKEND_CATCHUP_FROM`, `WORKDAY_PAUSES` (optional, legacy) – imported once as break rules on the first start with an empty database (see below), ignored afterwards.

### Admin page and break rules

`/admin` signs in through Keycloak (accounts with the admin role only; it does not use the token). It shows:

- **Client URLs**: the presets with the access token, ready to copy.
- **Calendar**: every day of a month with the image it gets, as the thumbnail Immich has generated already (a few KB, cropped by CSS; double-click a day for Immich's larger preview), plus why: a break, a replayed image or a shifted date.
- **Breaks**: rules stored in the database. Select days in the calendar to create one (a date range, or weekdays every week); the calendar previews the effect before saving.

How breaks work:

- Without rules every day gets the next image of the album's schedule (the "real date").
- A break day repeats the last workday's image. After a break the schedule continues on shifted ("virtual") dates, so no image is skipped, until the shifted schedule reaches a cumulative full shuffle; then it snaps back to the real date. A break during a full shuffle therefore skips those days' images, a break during the introduction of new uploads shifts them.
- **From here** rules only affect days from their creation on. **Retroactive** rules also replay, starting on their creation day, the images of the past days they cover, as if nobody had seen them.
- Days before today never change: a rule that already affected past days can only be ended, not deleted.

The legacy configuration `WORKDAYS_ONLY_SINCE=2026-11-23`, `WEEKEND_CATCHUP_FROM=2025-12-16`, `WORKDAY_PAUSES=2026-12-17..2027-01-03` becomes a retroactive weekend rule (Saturday and Sunday from 2025-12-16, created 2026-11-23) and a "from here" holiday rule.

### API Key Permissions

Minimum required permissions for the API key:
- album:read – to list assets in the album
- asset:read – to search album assets on Immich v3 and newer
- asset:download – to fetch the image (original/thumbnail)
- asset:view – optional: lets the admin calendar use Immich's thumbnails. Without it the server shrinks each original once and caches the result in `DATA_DIR/thumbs` (filled in the background after start)

Create a read-only key in Immich with these scopes.

## Install & Run

Run these commands from the `app` directory:

```bash
npm install
npm run start
```

Alternatively, with environment variables:

```bash
export IMMICH_API_KEY="<your_key>"
export IMMICH_BASE_URL="https://your.immich.server"
export IMMICH_ALBUM_ID="<album_id>"
export APP_ACCESS_TOKEN="<optional_token>"
npm run start
```

Then open: http://localhost:3000/?width=800&height=600&token=<optional_token>

For a 16:9 wallpaper, use `width=1920&height=1080`. Omit `date` for
today in Europe/Berlin, or supply a date such as `date=2026-10-13`.
The album is configured through `IMMICH_ALBUM_ID`, not a query parameter.
Older Immich versions return assets in the album response; newer versions
use paginated metadata search, which requires the additional `asset:read` scope.

## Usage

- Required query params: `width` and `height` (positive integers).
- The server calculates the aspect ratio `width:height`, determines the largest possible crop within the image that respects this ratio, and uses `smartcrop` to pick the best region.
- The output is the cropped image (no upscaling; it never exceeds the original dimensions).
- Images are introduced in deterministic, shuffled creation-date batches. After each introduction, the cumulative pool is shuffled again for each full cycle. Introductions and individual batch portions of a cycle avoid three consecutive assets in source-ID order; mixed cycles avoid runs longer than two assets from the same batch when the batch sizes allow it. If batch sizes make that impossible, the selector uses the smallest feasible maximum run.

Examples:

```bash
# Start the server with an access token configured
APP_ACCESS_TOKEN=secret npm run start

# Valid request (allowed)
curl -I "http://localhost:3000/?width=800&height=600&token=secret"

# Invalid token (rejected)
curl -I "http://localhost:3000/?width=800&height=600&token=bad"

# No token (rejected)
curl -I "http://localhost:3000/?width=800&height=600"
```
