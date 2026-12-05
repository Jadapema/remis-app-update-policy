# Remis app update policy

Temporary public hosting for the Remis staging mobile update policy.

Policy URL:

```text
https://jadapema.github.io/remis-app-update-policy/mobile-update.json
```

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

## Emergency rollback

Run `Disable update policy` from the Actions tab. It pauses the sync and
publishes an empty policy list. Enable `Sync Remis update policy` again to
resume automatic updates.
