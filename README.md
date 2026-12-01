# Struisbaai SDA Website

Website for the Struisbaai and Bredasdorp Seventh-day Adventist church community. This repository was extracted from the nested `sda-struisbaai-website` app in `cloudkid-labs/sda-tygerberg-website`; its source history is preserved.

Astro static output, React islands, Tailwind CSS, TypeScript, and a Cloudflare Worker.

## Shared SDA site core

This church keeps its own site repository, styling, CMS data, and Worker. It
uses `@cloudkid-labs/sda-church-site-core` for the shared church configuration,
visit map UX, and safe CMS slug/link rules. The richer Struisbaai CMS and member
features remain site-owned because they include church-specific board and
content workflows. `sda-church-site-template` remains the starter for new
churches; this repo adopts its core-package update and build workflow.

GitHub Packages access is required for local installs and Actions. Set
`NODE_AUTH_TOKEN` locally to a token with `read:packages`; in GitHub, either
grant this repository Actions access to the core package or set
`GH_PACKAGES_READ_TOKEN` as both an Actions and Dependabot secret. Do not commit
the token. Enable repository auto-merge and protect `main` with the
`Build Struisbaai site / build` and `Require review for major core updates /
major-core-review` checks.

## Run locally

```sh
nvm use
npm ci
npm run dev
```

Other useful commands:

```sh
npm run build
npm run worker:dev
npm run typecheck
npm test
```

## Deployment status

The `devtest` Worker uses `https://struisbaai-sda.cloudkid.link`. It is a no-index preview with its own private CMS bucket and no email binding. Run the GitHub Actions workflow manually or push a `devtest-*` tag to deploy the current commit. Set the repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` first.

For gallery authoring, configure `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
`SESSION_SECRET`, and `BOARD_ALLOWED_EMAILS` on the corresponding Worker. Use
church-approved editor addresses and a separate session secret for each
environment. Register each environment's `/auth/callback` URL with the
Struisbaai Google OAuth app. After devtest verification, set the production
GitHub Actions variable `PUBLIC_GALLERY_ENABLED` to `true` to show the navigation link.

The homepage's Photo Galleries section sits under Resources. It is configured,
not hardcoded: `src/data/churchSite.ts` declares the `photo-galleries` section
and `src/data/uiConfig.ts` sets `'home.photo-galleries'` (set it to `false`, or
remove the section entry, to hide it). It also needs at least one published
gallery - the Worker reads the published list per request, so an empty list
leaves no heading or link behind and publishing a gallery makes the section
appear without a rebuild.

The church confirmed `sdastruisbaai.co.za` as its production domain, and the default Worker is configured to bind it as a Cloudflare Custom Domain on deployment. The domain must be an active Cloudflare zone without a conflicting CNAME. Contact details, board accounts, social channels, and content also need confirmation before production services are enabled. The extracted site still contains Tygerberg-specific copy and contact values; review and replace those before public launch. Do not add Tygerberg mail addresses, R2 buckets, OAuth accounts, or other infrastructure to this repository.

### Board Mail storage

Only this Worker may write objects under `submissions/` and `sent/`
in the `SUBMISSIONS` bucket. Do not import, overwrite or reuse keys in those
prefixes while the Worker is active. Board Mail supports Trash and Restore,
not permanent deletion: the R2 Worker binding cannot delete conditionally.
Trash keeps the original object; it is not an expiry policy.

Board Mail caps each scan at 950 R2 list/get operations to leave headroom
under the [Workers Free internal subrequest limit](https://developers.cloudflare.com/workers/platform/limits/#subrequests).
Inbox and Sent return `503 mailbox-limit` rather than a partial list.
Inbox scans can likewise stop filing emailed replies; their normal email
delivery is separate. At common page sizes a list can reach this limit
around 950 stored objects, including trash and messages the caller cannot
see. A retention policy approved by the church or an indexed mailbox is
needed before that volume; there is no automatic deletion or backfill.

## Site content

Church-specific content is in `src/data/`; preview-only feature switches are in `src/data/featureFlags.ts`. The extracted copy has not yet been fully adapted for Struisbaai. Treat inherited church names, contact details, social links, and page copy as placeholders until the Struisbaai church confirms them.

## Hosted architecture map

The noindex devtest overview is served at [infra.struisbaai-sda.cloudkid.link](https://infra.struisbaai-sda.cloudkid.link/). It follows the current preview configuration; production remains gated on domain activation and content review.
