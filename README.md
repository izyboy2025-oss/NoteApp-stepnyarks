# Notes (plain HTML/CSS/JS)

Same app as before, rebuilt with no build step and no framework — just static
files. Works on phones, tablets, and desktops (phones get a single full-screen
view that swaps between list/editor/settings; tablets and wider get a
side-by-side list + editor layout, like Notes on a Mac).

## 1. Create your Supabase project

1. Go to [supabase.com](https://supabase.com) → New project.
2. Open **SQL Editor** → New query, paste the contents of `supabase/schema.sql`,
   and run it. This creates the `notes` table with Row Level Security so each
   user only ever sees their own notes.
3. Go to **Project Settings → API** and copy your **Project URL** and
   **anon public** key.

## 2. Configure the app

Open `js/config.js` and paste in your values:

```js
window.SUPABASE_CONFIG = {
  url: 'https://xxxxx.supabase.co',
  anonKey: 'xxxxx',
}
```

That's the only edit required.

## 3. Turn on Google sign-in (optional)

1. In Supabase: **Authentication → Providers → Google** → toggle on.
2. Create an OAuth Client ID/Secret at
   [Google Cloud Console → Credentials](https://console.cloud.google.com/apis/credentials)
   (type: **Web application**).
3. Add the redirect URI Supabase shows you on that same settings page
   (`https://<your-project-ref>.supabase.co/auth/v1/callback`) to the Google
   client.
4. Paste the Client ID/Secret into Supabase's Google provider settings.

Email/password sign-in works immediately with no setup — that's the fallback
for signing in on a device where Google isn't convenient. Users can set a
password anytime from **Settings**.

## 4. Run it

Because the browser blocks some things (like Google sign-in redirects) on
plain `file://` pages, run it through a tiny local server rather than
double-clicking `index.html`:

**Mac/Linux/Windows with Python installed:**
```bash
cd notes-app
python3 -m http.server 8080
```
Then open `http://localhost:8080`.

**With Node installed instead:**
```bash
npx serve .
```

**VS Code:** install the "Live Server" extension, right-click `index.html` →
"Open with Live Server."

## 5. Deploy

It's just static files — drag the whole folder into Netlify, or run
`npx vercel` inside it, or upload it to any static host / GitHub Pages. No
build command needed.

After deploying, add your live URL to **Supabase → Authentication → URL
Configuration → Redirect URLs** (and to the Google OAuth client's authorized
redirect URIs) so sign-in works there too.

On a phone, open the deployed URL and use "Add to Home Screen" (Safari/Chrome
share menu) to make it launch full-screen like a native app.

## How autosave/backup works

- Typing updates the note on screen instantly and schedules a save to
  Supabase about 0.7 seconds after you stop typing.
- Leaving a note (the back button) flushes any pending save immediately.
- **Back Up Now** in Settings triggers that exact same flush on demand and
  shows "Last backed up at …".
- Deletes are soft deletes (`is_deleted`), so nothing is destroyed outright.

## Trash

Deleting a note moves it to the **Trash** tab instead of removing it right
away. From there you can restore it or delete it permanently. Anything left
in Trash is automatically and permanently deleted after 60 days.

That 60-day cleanup runs client-side — it fires quietly whenever the app
loads for a signed-in user, deleting anything past its expiry date. That's
fine for personal use, but it means expired notes only actually get purged
the next time you (or another device on your account) open the app, not on
a fixed schedule. If you want a guaranteed daily cleanup regardless of
whether anyone opens the app, you can add a scheduled job in Supabase
(**Database → Cron Jobs**, using `pg_cron`) running:

```sql
delete from public.notes
where is_deleted = true
  and deleted_at < now() - interval '60 days';
```

## Offline, caching & app switching

- **Instant reopen:** notes are cached on the device and shown immediately;
  Supabase refreshes them in the background. The last open screen is restored
  if you left less than 2 hours ago (`VIEW_RESTORE_MAX_AGE_MS` in `js/app.js`).
- **Unsaved-edit protection:** every keystroke is also written to a small local
  draft, removed only after Supabase confirms the save. If the app is killed or
  offline, the draft is re-sent on next launch. If the note was changed on
  another device (or deleted) in the meantime, your text is saved as a separate
  "(recovered)" note instead of overwriting anything.
- **Service worker (`sw.js`)** caches the app files. `supabase-js` is bundled in
  `vendor/` instead of loading from a CDN. **When you deploy changes, bump
  `VERSION` in `sw.js`.**
- No database/schema changes are needed.
- Limitation: creating a *new* note still needs a connection. Two devices
  editing the same note at the same moment is still last-save-wins.

- **Back button:** opening a note/screen adds a browser-history entry, so the
  phone's Back (or swipe-back) returns to the notes list instead of closing the
  app. Back from the list exits as usual.
- **Scroll & cursor:** when the app restores itself after being unloaded, the
  open note's scroll position and cursor are restored too.
