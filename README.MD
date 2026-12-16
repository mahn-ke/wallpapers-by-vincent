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
  - `WORKDAYS_ONLY_SINCE` (optional, `YYYY-MM-DD`) – from this date on, new images are only shown on workdays (Mon–Fri); Saturday and Sunday repeat Friday's image. Used by [teamsbg-by-vincent](https://github.com/mahn-ke/teamsbg-by-vincent).
  - `WEEKEND_CATCHUP_FROM` (optional, `YYYY-MM-DD`, requires `WORKDAYS_ONLY_SINCE`) – the weekend images assigned between this date and `WORKDAYS_ONLY_SINCE` are replayed first, one per workday. After that the schedule continues where it stood on `WORKDAYS_ONLY_SINCE` and advances on workdays only, until it reaches a cumulative full shuffle; from then on the real date is used again.
  - `WORKDAY_PAUSES` (optional, requires `WORKDAYS_ONLY_SINCE`) – comma-separated inclusive date ranges such as `2026-12-17..2027-01-03`. Pause days are treated like weekends: they repeat the image of the last workday before the pause, and the schedule continues after the pause with the image the first pause day would have shown. Once the schedule has switched back to the real date, pause days are skipped like weekends instead of shifting it.

### API Key Permissions

Minimum required permissions for the API key:
- album:read – to list assets in the album
- asset:read – to search album assets on Immich v3 and newer
- asset:download – to fetch the image (original/thumbnail)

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
