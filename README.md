# Remis app update policy

Temporary public hosting for the Remis mobile update policies.

Policy URLs:

```text
https://jadapema.github.io/remis-app-update-policy/mobile-update.json             (staging)
https://jadapema.github.io/remis-app-update-policy/mobile-update-production.json  (production)
```

Production builds read their file from 2.32.0 on; 2.31.5 and earlier were built
without a policy address.

## Automatic updates

The `Sync Remis update policy` workflow runs every ten minutes. It looks at the
last 20 `Staging CI/CD` runs in `remisapp/remis-app`, skips the
`chore(release): … [skip deploy]` runs, and uses the newest run in which both
the Android and iOS deploy jobs succeeded. The release version comes from the
`chore(release)` commit pushed to `staging` during that run.

The published policy:

- asks older builds to update, recommended for 24 hours and mandatory after that,
  counted from the first publication of that release;
- expires 30 days after publication unless a later release replaces it;
- uses the full-screen update screen (`presentation: "full_screen"`);
- includes `releaseNotes` from `update-policy/release-notes.json` at the release
  tag, only when that file changed since the previous release tag.

Each scheduled run re-enables the workflow so GitHub does not pause it after 60
days without commits here.

The repository secret `REMIS_REPO_TOKEN` must contain a fine-grained personal
access token with read-only access to:

- Actions
- Contents
- Metadata

for `remisapp/remis-app`. If it expires, the sync run fails and the last policy
stays published.

To preview the policy locally without publishing:

```bash
REMIS_REPO_TOKEN="$(gh auth token)" POLICY_OUTPUT=/tmp/mobile-update.json node scripts/sync-policy.mjs
```

## Production policy

Nothing publishes production automatically: a store approval cannot be read
from a deploy run. Once a release is live in both stores, run
`Publish production policy` from the Actions tab:

- `release_version`: the version people can download, for example `2.32.0`.
- `mode`: `optional` (can be skipped for good), `recommended` (asks again every
  24 hours, the default) or `mandatory` (recommended for `mandatory_after_days`
  days, then it blocks the app until it is updated).
- `platforms`: `both`, `ios` or `android`. The other platform keeps its rule.
- `android_live`: tick it after checking the version is live in Google Play
  production. There is no public way to read the Play version.

The run fails without publishing when the App Store for Nicaragua does not serve
that version yet. It takes the release notes from the release tag, only when
`update-policy/release-notes.json` changed since the previous release. The rule
expires after 60 days. The file is committed to `main`, so later staging
deploys keep it.

## Emergency rollback

Run `Disable update policy` from the Actions tab and choose `staging`,
`production` or `both`. Staging pauses the sync and publishes an empty list;
production commits an empty list. Enable `Sync Remis update policy` again to
resume automatic staging updates.
