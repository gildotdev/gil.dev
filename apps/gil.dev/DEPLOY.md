# gil.dev on Cloudflare Workers

Install dependencies from the workspace root with `pnpm install --frozen-lockfile`. Run the remaining commands from `apps/gil.dev` with Wrangler authenticated to the personal Cloudflare account. If Wrangler has access to several accounts, set `CLOUDFLARE_ACCOUNT_ID` to the intended account ID.

## Deploy and verify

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

The key generation command creates the private key with owner-only permissions. Keep a backup outside the repository. Cloudflare receives the public key for encryption. If rotating keys, retain each private key while there are submissions encrypted with its public key.

## Switch the domain

1. In Cloudflare, add `gil.dev` as a DNS zone and reconcile the imported records against the Netlify DNS zone, including mail, TXT verification, and other subdomains. Change the authoritative nameservers at the registrar after verifying the records. Keep the existing website records pointing at Netlify until the Cloudflare zone is active.
2. Save a copy of the Netlify web records for rollback. Attach `gil.dev` to the Worker as a [Custom Domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/). Preserve or recreate the current `www` redirect if it exists. Cloudflare may require removing a conflicting web record before attaching the domain.
3. Repeat the smoke tests on `https://gil.dev`. Keep the Netlify deployment available until that verification is complete. To roll back the site, detach the Worker custom domain and restore the Netlify web records.

## Collect and export addresses

Share `https://gil.dev/address-book#invite=YOUR_INVITE_TOKEN`. Anyone with the link can submit a mailing address. Replace `ADDRESS_BOOK_INVITE` to invalidate previous links. The API accepts writes with a valid invite. It has no read endpoint.

The Worker receives the form over HTTPS and encrypts each address with a fresh AES-256-GCM key, which it wraps with the owner's RSA-OAEP public key. D1 stores the encrypted address, wrapped key, nonce, key fingerprint, submission ID, and time. The owner runs the following export locally with their private key.

```sh
pnpm exec wrangler d1 execute ADDRESS_BOOK --config wrangler.jsonc --remote --json \
  --command 'SELECT * FROM address_submissions ORDER BY submitted_at, id' > /path/to/encrypted-rows.json
node scripts/address-book.mjs export /path/to/encrypted-rows.json /path/to/addresses.json /path/to/private.pem
```

The export command creates a plaintext JSON file with owner-only permissions and refuses to overwrite an existing file. Pass multiple private-key paths at the end of the command if the database contains submissions encrypted under different keys.

For local testing, run the migration with `--local` in place of `--remote`, put a test invite and test public key in the ignored `.dev.vars` file, and run `pnpm dev`. If using `.dev.vars` and testing Micro.blog, include its local token there as well. Use synthetic addresses in local and deployment smoke tests.
