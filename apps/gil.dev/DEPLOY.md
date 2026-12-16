# gil.dev on Cloudflare Workers

## Automatic deployments

Every push to `main` in `gildotdev/gil.dev` triggers Cloudflare Workers Builds for the `www` Worker. Preview builds are disabled. Cloudflare runs these commands from the repository root, independently of GitHub Actions.

1. Build the site and check internal links with `pnpm --dir apps/gil.dev build && pnpm --dir apps/gil.dev check:links`.
2. If both succeed, deploy with `pnpm --dir apps/gil.dev exec wrangler deploy --keep-vars`.

Check the Cloudflare build on the GitHub commit or open the `www` Worker’s Deployments tab to confirm which version is live.

## Manual deployment

Install dependencies from the workspace root with `pnpm install --frozen-lockfile`. Run the remaining commands from `apps/gil.dev` with Wrangler authenticated to the personal Cloudflare account. If Wrangler has access to several accounts, set `CLOUDFLARE_ACCOUNT_ID` to the intended account ID.

### Deploy and verify

1. On the first deployment, use `pnpm exec wrangler d1 create gil-dev-address-book`. Set the returned `database_id` on the existing `ADDRESS_BOOK` binding in `wrangler.jsonc`.
2. Apply the schema with `pnpm exec wrangler d1 migrations apply ADDRESS_BOOK --config wrangler.jsonc --remote`.
3. Build with `pnpm build` and deploy with `pnpm exec wrangler deploy`. For the initial deploy you can pass `--secrets-file /path/to/worker-secrets.json` to set the bindings at the same time. Use a JSON object containing only the Worker secrets listed below and store it outside the repository with owner-only permissions.
4. On the returned `workers.dev` URL, verify the homepage, live posts, `/blog` redirect, notes, RSS, and a synthetic submission before switching the domain.

Use `pnpm exec wrangler secret put NAME` to update a single binding on the deployed Worker:

| Binding | Value |
| --- | --- |
| `SECRET_MICROBLOG_TOKEN` | The existing Micro.blog Micropub token for live posts |
| `ADDRESS_BOOK_PUBLIC_KEY` | Base64 SPKI public key printed by `node scripts/address-book.mjs keygen /path/to/private.pem` |
| `ADDRESS_BOOK_INVITE` | Share token printed by `node scripts/address-book.mjs invite` |
| `ADDRESS_BOOK_NOTIFY_TO` | Verified destination email for address book alerts |

The key generation command creates the private key with owner-only permissions. Keep a backup outside the repository. Cloudflare receives the public key for encryption. If rotating keys, retain each private key while there are submissions encrypted with its public key.

## Switch the domain

1. In Cloudflare, add `gil.dev` as a DNS zone and reconcile the imported records against the Netlify DNS zone, including mail, TXT verification, and other subdomains. Change the authoritative nameservers at the registrar after verifying the records. Keep the existing website records pointing at Netlify until the Cloudflare zone is active.
2. Save a copy of the Netlify web records for rollback. Attach `gil.dev` to the Worker as a [Custom Domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/). Preserve or recreate the current `www` redirect if it exists. Cloudflare may require removing a conflicting web record before attaching the domain.
3. Repeat the smoke tests on `https://gil.dev`. Keep the Netlify deployment available until that verification is complete. To roll back the site, detach the Worker custom domain and restore the Netlify web records.

## Webmentions on garden notes

Original notes with a gil.dev canonical URL publish microformats2 markup. Notes marked as references and pages with an external canonical URL, including the Micro.blog mirrors, use the original site for replies.

Add `https://gil.dev` as a site in [Webmention.io](https://webmention.io/) and enable moderation for it. Add the receiver URL from the dashboard as `PUBLIC_WEBMENTION_ENDPOINT` in `apps/gil.dev/.env` or in the build environment. For example, `PUBLIC_WEBMENTION_ENDPOINT=https://webmention.io/gil.dev/webmention`. The value is public and must be present at build time because the notes are prerendered.

After building and deploying, send a [Webmention](https://www.w3.org/TR/webmention/) from a public reply with a `u-in-reply-to` link to a note’s canonical URL. Approve it in the Webmention.io dashboard and reload the note to see it below the content. The site reads up to 20 recent public text replies for each note and links to the source.

## Collect and export addresses

Share `https://gil.dev/address-book#invite=YOUR_INVITE_TOKEN`. Anyone with the link can submit their name and mailing address. Email and apartment, suite, or unit are optional. For a region or postal code that does not apply, enter `N/A`. Replace `ADDRESS_BOOK_INVITE` to invalidate previous links. The API accepts writes with a valid invite. It has no read endpoint.

The Worker receives the form over HTTPS and encrypts each address with a fresh AES-256-GCM key, which it wraps with the owner's RSA-OAEP public key. D1 stores the encrypted address, wrapped key, nonce, key fingerprint, submission ID, and time.

To enable notifications, onboard `notifications.gil.dev` for [Cloudflare Email Sending](https://developers.cloudflare.com/email-service/get-started/send-emails/), verify the destination email in Cloudflare, and set `ADDRESS_BOOK_NOTIFY_TO` on the Worker. Each new entry triggers an email with the submitter’s name and any email address they provided. The mailing address stays in D1. If sending fails, the entry stays saved and the Worker logs `address_book_notification_failed`.

Run the export from the repository root while signed in to Wrangler.

```sh
pnpm address-book:export
```

The command uses `~/.config/gil-dev/address-book/private.pem` and saves timestamped JSON, CSV, and vCard (`.vcf`) files in `~/Downloads`. All three contain decrypted addresses, have owner-only permissions, and use the same base filename. The command refuses to overwrite an existing file. To choose a destination or use a restored key, run `pnpm address-book:export /path/to/addresses.json /path/to/private.pem`. The CSV and VCF files are saved alongside the JSON file. Pass additional key paths if addresses were encrypted under different keys.

For local testing, run the migration with `--local` in place of `--remote`, put a test invite and test public key in the ignored `.dev.vars` file, and run `pnpm dev`. If using `.dev.vars` and testing Micro.blog, include its local token there as well. Use synthetic addresses in local and deployment smoke tests.
