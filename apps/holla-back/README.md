# Holla Back

Holla Back is a mobile-friendly web app for private, asynchronous video messages. Create a room, share an invite link, and record a video in your browser or upload an MP4 or WebM. Room members can watch and reply whenever they’re ready. Use the toolbar’s refresh button to check for new messages.

## Run locally

Use the [monorepo's Node.js and pnpm versions](../../README.md#requirements-and-installation). Run these commands from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm --filter @gilcreque/holla-back db:local
pnpm --filter @gilcreque/holla-back dev
```

Open [localhost:8787](http://localhost:8787). Create a room and use its invite link in a separate browser profile or private window to test a second participant on the same machine. Local development uses Wrangler’s D1 and R2 emulators and needs no Cloudflare account. Camera and microphone access require HTTPS or localhost.

## Deploy the private pilot to holla.gil.dev

1. Sign in to the Cloudflare account that owns the `gil.dev` zone with `pnpm --filter @gilcreque/holla-back exec wrangler login`. Confirm the account with `pnpm --filter @gilcreque/holla-back exec wrangler whoami`.
2. Put the existing production Wrangler config in `apps/holla-back/wrangler.deploy.jsonc`. This file is ignored by Git. It supplies the production D1 and private R2 bindings, email binding, schedules, and custom domain. The checked-in `wrangler.jsonc` uses local resources for development and build checks.
3. Run `pnpm --filter @gilcreque/holla-back build` and `pnpm --filter @gilcreque/holla-back db:remote`.
4. Run `pnpm --filter @gilcreque/holla-back deploy`. Wrangler uses the custom-domain route in `wrangler.deploy.jsonc` to attach the Worker to [holla.gil.dev](https://holla.gil.dev).
5. Set a long, randomly generated `OWNER_SETUP_KEY` as a Worker secret. Keep it private.

## Claim owner access

1. Open [owner setup](https://holla.gil.dev/#setup) in the browser profile you plan to use to manage Holla Back. Use the profile that already has access to your rooms if you previously created any.
2. Enter the `OWNER_SETUP_KEY`. After the first successful claim, setup closes. The owner browser can create rooms from the Rooms panel without entering a key again.
3. Share room invite links with guests. Guests can join and send videos in the room they were invited to.

Link your AT Protocol account from the owner browser to restore owner access on other devices. Until you link, keep that browser profile and its site data.

## Accounts across devices

Select **Sign in** with your Bluesky handle to restore your rooms on another device. Changing your AT handle does not change your Holla Back account. From a room invite, choose **Sign in to join** to open the room as soon as sign-in finishes. Choose **Join as guest** for access from the current browser.

If this browser already has rooms or owner access, open **Rooms → Link account** to keep that existing profile across devices. If you already linked from another browser, choose **Sign in to an existing account instead**.

The current AT Protocol sign-in supports Bluesky-hosted accounts, including accounts with custom domain handles. The app requests only the `atproto` identity scope. Tokens from the provider are not retained after sign-in. Private rooms still require a room invitation on first join.

To configure OAuth on another deployment, set `ACCOUNT_ORIGIN` to the public HTTPS origin, set `ATPROTO_PRIVATE_JWK` to the JSON of an ES256 private JWK with a key ID, and apply the database migrations. Holla Back serves OAuth client metadata and the public signing key under `/api/account/`.

## Email sign-in links

On a Worker with `EMAIL_IDENTITY_KEY` set, users can sign in with an emailed link. The Worker uses the `SIGNIN_EMAIL` binding and sends from `holla-back@notifications.gil.dev`. The links expire after 15 minutes, work once, and require confirmation after opening. Opening on another browser requires reentering the recipient address. To add email to an existing profile, use **Link account** or **Account → Add email sign-in** and open the confirmation link in that same browser.

Before enabling email sign-in for arbitrary recipients, verify that the Cloudflare account allows sending to them. Workers Free supports verified recipients only. Set `EMAIL_IDENTITY_KEY` to a stable, randomly generated Worker secret. It is used to identify verified email addresses in storage, and changing it without migrating account identities will disrupt email sign-in. The app allows at most two send attempts per address in 15 minutes and 60 sends per rolling day for the deployment. Cloudflare applies its own account-level limits.

## Display names and profile photos

Open **Account → Edit profile** to set a display name or upload a photo. The first Bluesky sign-in imports the public display name, handle, and photo. Use **Sync from Bluesky** to refresh those details on an already-linked account. A name or photo you set in Holla Back takes precedence. Profile photos are served by Holla Back, and room bylines are visible to room members.

## Public rooms and spam limits

Room owners can upload or remove a photo with **Edit room icon** in the room header. Icons appear in the header and room lists. Private room icons are visible to members.

The home page opens the first public room. Anyone can browse public rooms and watch their videos without joining or signing in. Choose **Join to post** to send videos or replies. Rooms start private. In a room you own, open **Room visibility** in the header and select **Make public**. Returning the room to private revokes access for public viewers and public-only members. Invite members keep their access. Room owners can remove any video from their rooms.

Steady traffic from a single IP is limited to 180 API reads and 60 API writes per minute. Join attempts are limited to 10 per minute per IP. Upload attempts are limited to 6 per minute per profile and IP, and 24 per minute per room. These [Workers rate limits](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) are approximate and enforced per Cloudflare location.

D1 also enforces hard limits on new uploads over a rolling 24-hour period across Cloudflare locations. The limits are 20 per profile, 75 per room, and 250 for the whole app. Once an upload has reserved a slot, deleting it does not reclaim that slot during the window.

## Recording

After enabling the camera, use **Flip camera** when two cameras are available or **Choose camera** when there are three or more. Use **Choose microphone** when more than one microphone is available. Choose your inputs before starting the recording.

Select **Use two cameras** to record a 640 × 640 video with both feeds and the selected microphone. Two portrait feeds go side by side and two landscape feeds stack. For mixed orientations, the first camera determines the layout and the second feed fits inside its panel. Simultaneous capture depends on the browser and device. Use **Use one camera** to return to single-camera recording.

Starting a recording opens a live preview for up to four room members with the room open. Sound starts automatically when the browser allows it. If the browser blocks audio, use **Unmute**. Use **Stop watching** to dismiss the preview. The recorder shows a large countdown for the last seven seconds and posts the video automatically when you stop or reach 60 seconds. If posting fails, you can retry from the recorder. The live video uses a direct WebRTC connection. Viewers on restrictive networks may be unable to connect until a media relay is configured.

## New-video notifications

Signed-in users can enable browser or email alerts under **Account → Notifications**. Browser alerts are enabled per device and require browser permission. On iOS and iPadOS, open Holla Back from the Home Screen. For email alerts, enter your verified sign-in address or verify a different address. You can disable alerts from the same settings.

The Worker checks for new videos every five minutes. Alerts are grouped, skip uploads by the recipient, and open Holla Back without including room names or captions in the alert. Browser alerts skip videos the recipient has already seen in the room. Email delivery is limited to one attempt per account every 30 minutes and 40 attempts per day across the app.

Set the `VIDEO_VAPID_JWK` Worker secret to an ES256 private JWK and `NOTIFICATION_EMAIL_KEY` to a base64url-encoded 32-byte key. Keep both keys stable so existing browser subscriptions and encrypted email addresses keep working.

## Room history

Open rooms receive new-video updates over a WebSocket and refresh when the connection returns. Updates keep your place if you’re watching a video or reading older messages. Use **Jump to latest** to move to new videos.

Rooms open with the latest 20 videos. Use **Load older videos** to page back. Videos stay available until someone with permission deletes them.

Use **Share link** on a video to copy a link that opens that spot in the room’s feed. Anyone can open a public video link. Private video links require room access. After joining, use **Reply** to record or upload a video reply. Replies appear in chronological order and link back to the original video.

On mobile, the feed gently snaps to nearby video cards. Opening a video link centers that clip and can play it muted. Use **Unmute** for sound or **Play** if autoplay is unavailable or reduced motion is enabled.

The home page and video links include Open Graph and X card metadata. Public video links show the room name, the caption when present, and a frame from the video when a poster is available. Private video links use a generic Holla Back card. Public video links also advertise an embedded player. When the embed lacks a room member’s session, it links to the public video on Holla Back.

## Replies from other websites

Public video permalinks include [microformats2 post markup](https://microformats.org/wiki/h-entry). A native video reply links to its original video with `u-in-reply-to` while that video is available.

To receive [Webmentions](https://www.w3.org/TR/webmention/), add the Holla Back hostname to your [Webmention.io](https://webmention.io/) account and enable moderation for that site. The homepage advertises the shared gil.dev receiver so Webmention.io can verify the hostname. Set `vars.WEBMENTION_ENDPOINT` in `wrangler.deploy.jsonc` to the same public receiver URL, `https://webmention.io/gil.dev/webmention`, to enable discovery on public video permalinks and display their replies. Use the dashboard to approve or remove replies.

Senders publish a reply on their own site, link to the video's `/watch/…` permalink, and send a Webmention. Mark the link `u-in-reply-to` within the reply's `h-entry` so Webmention.io classifies it as a reply. Holla Back reads the public feed for that video and shows up to 20 recent text replies with their source links. You can open **Replies from other sites** on any public video card. The section opens automatically when you visit the video's permalink. The section and endpoint are available for public videos only.

## Video posters

New recordings and uploads get a JPEG preview made from a video frame in the sender’s browser. Posters are deleted with their clips. Older clips can show their first frame when they scroll into view, depending on the browser’s video support. The app limits each saved poster to 32 KB and all saved posters to 64 MB in D1.

## Video access

Video files are stored in the private R2 bucket. The Worker checks room visibility for video and poster reads, including byte-range requests. Private-room reads require a session and membership. Video files and in-feed posters are served only to same-origin app requests, without shared caching. Public social preview posters use a separate JPEG URL. Holla Back does not issue R2 bearer download links.

## Theme

The app uses gil.dev’s Rosé Pine Dawn and Rosé Pine themes. The sidebar theme switch remembers your choice on this device. Departure Mono is served locally under the included SIL Open Font License. Body text uses Dank Mono if installed and otherwise uses the device’s monospace font.

## Cost and storage

| Cloudflare service | Role | Included usage |
| --- | --- | --- |
| [Workers](https://developers.cloudflare.com/workers/platform/pricing/) | Serve the app and authorize API requests and playback | Static asset requests are free. The Workers Free plan includes 100,000 Worker requests per day. |
| [D1](https://developers.cloudflare.com/d1/platform/pricing/) | Store room membership, browser sessions, and clip metadata | 5 million rows read and 100,000 rows written per day, with 5 GB total storage on Workers Free. |
| [R2 Standard](https://developers.cloudflare.com/r2/pricing/) | Store original video files in a private bucket | 10 GB-month, 1 million Class A operations, and 10 million Class B operations per month, with free egress. Usage above the inclusion is metered. |

App limits are 25 MB per clip, 250 MB per room, and 5 GB of stored or reserved video across the deployment. Those caps bound app storage, while Cloudflare meters usage at the account level. Workers stream private videos with byte-range playback. The browser records the video and Cloudflare Stream, transcoding, email, and SMS services are unnecessary for this pilot. A scheduled Worker removes abandoned uploads, and senders can delete their own videos.

Invites expire after seven days. Generating a replacement invalidates the previous link and existing members keep access. Guests who join without linking an account will need a fresh invite if they clear their cookies or switch devices. Uploaded files must use codecs the recipient’s browser can play.
