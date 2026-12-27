# Showup

An accountability workout tracker for partners and small groups, built as an installable web app (PWA).
Set a weekly goal, snap a photo as proof of every workout, and keep each other honest with light stakes.

Showup is an original app: its own name, design and code. The feature set is modelled on the
partner-accountability genre (weekly goals, photo proof, wagers, nudges).

## What it does

| Feature | How it works |
| --- | --- |
| Weekly goal | Each person picks 1–7 workout days per week (Monday to Sunday, in their own time zone). |
| Photo proof | Log a workout with the in-app camera (front or back) or an upload, plus an optional caption. |
| Teams | Every account gets an invite code. Share it to pair up, or form a group of up to 6. |
| Shared week view | Everyone's progress and day-by-day pips, updated as photos come in. |
| Reactions and comments | Five emoji reactions and comments on every workout. |
| Wagers | Each person sets what they owe if they miss the week. Missed weeks land on "the tab" until a teammate marks them paid. |
| Streaks and treats | Team streak counts weeks in a row where everyone hit their goal. Set a shared reward for reaching N weeks. |
| Nudges | Poke a teammate who has not logged today (in-app banner plus push notification). |
| Promises | Forgot the photo? Send a promise; a teammate decides whether it counts. |
| Reminders | Choose training days and a time; get a push if you have not logged by then. |
| History | Month calendar of everyone's workouts and weekly recaps. |
| Account | Change name, photo, password; delete account and all its data. |

Not included, because the web platform cannot do them: home-screen widgets, locking other apps,
and arrive-at-the-gym location reminders. There is no paywall.

## Run locally

Requires Node.js 22.13 or newer (uses the built-in `node:sqlite`).

```sh
npm install
npm start          # http://localhost:3000
```

Data (SQLite database, photos, push keys) is stored in `./data`. Back up that folder.

## Deploy

The app is one Node process with a data folder. Any host that runs a container or Node with a
persistent disk works (a VPS, Fly.io, Railway, Render, a home server).

```sh
docker compose up -d --build     # serves on port 3000, data in the showup-data volume
```

**HTTPS is required.** Camera access, install-to-home-screen and push notifications only work on
`https://` (or `localhost`). Put the app behind a TLS-terminating reverse proxy. With Caddy this is the
whole config:

```
showup.example.com {
    reverse_proxy localhost:3000
}
```

Configuration (environment variables):

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on. |
| `DATA_DIR` | `./data` (`/data` in Docker) | Where the database, photos and push keys live. Must persist. |
| `VAPID_SUBJECT` | `mailto:admin@example.com` | Contact address sent to push services. Set it to a real mailbox; Apple may reject pushes otherwise. |

| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | unset | Turn on "Continue with Google". Leave unset for email and password only. |
| `PUBLIC_URL` | derived from the request | Public address, e.g. `https://showup.example.com`. Set it if the Google redirect address comes out wrong behind your proxy. |

**Google sign-in (optional).** In the Google Cloud console create an OAuth client of type "Web application",
add `https://YOUR-DOMAIN/auth/google/callback` as an authorised redirect URI (`http://localhost:3000/auth/google/callback`
for local testing), and set the two variables above. `npm start` also reads them from a `.env` file in
the project folder, and Docker Compose reads the same file. A Google sign-in whose verified email matches an existing
account is connected to that account; the account's old password is removed at that point, because nobody had
proved ownership of the email when it was set. The person can set a new one under Profile & account.

Push keys are generated on first start and saved to `DATA_DIR/vapid.json`. If that file is lost,
everyone has to turn notifications off and on again.

## Installing on a phone

- **iPhone / iPad:** open the site in Safari, tap Share, then "Add to Home Screen". Open it from the
  icon, then turn on notifications under the **Us** tab (iOS only allows push for installed web apps).
- **Android:** open in Chrome and accept the install prompt, or use the browser menu → "Install app".

## Project layout

```
server.js              API, auth, weekly settlement, push, reminders
public/                the client: index.html, app.js, style.css, sw.js, manifest, icons
scripts/make-icons.js  regenerates the icon PNGs
Dockerfile, docker-compose.yml
```

## Notes for operators

- Anyone who can reach the site can create an account. Photos are only served to members of the team
  they were logged in.
- There is no password-reset email (no mail server needed). To reset someone's password, delete their
  session and set a new hash, or have them create a new account.
- Sign-in attempts are rate-limited per IP in memory; run a single instance.
