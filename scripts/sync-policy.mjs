#!/usr/bin/env node

import fs from 'node:fs'
import path from 'node:path'

const repository = process.env.REMIS_REPOSITORY ?? 'remisapp/remis-app'
const token = process.env.REMIS_REPO_TOKEN
const runIdOverride = process.env.REMIS_RUN_ID?.trim()
const manualVersion = process.env.RELEASE_VERSION?.trim()
const activate = process.env.ACTIVATE_POLICY === 'true'
const outputPath = path.resolve(
  process.env.POLICY_OUTPUT ?? 'public/mobile-update.json'
)
const policyUrl =
  process.env.POLICY_URL ??
  'https://jadapema.github.io/remis-app-update-policy/mobile-update.json'
const releaseNotesPath = 'update-policy/release-notes.json'
// How many recent staging runs to inspect. Each release produces two runs: the
// merge that deploys and the `chore(release): X.Y.Z [skip deploy]` commit,
// whose run is skipped. Looking further back also survives a failed deploy.
const recentRuns = 20

const writeOutput = (name, value) => {
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`)
  }
}

if (!manualVersion && !token) {
  writeOutput('changed', 'false')
  writeOutput('release-version', 'not-configured')
  writeOutput('run-id', 'none')
  console.log('Automatic synchronization skipped: REMIS_REPO_TOKEN is not configured')
  process.exit(0)
}

class NotFoundError extends Error {}

const request = async (endpoint) => {
  if (!token) {
    throw new Error('REMIS_REPO_TOKEN is required for automatic synchronization')
  }

  const response = await fetch(`https://api.github.com${endpoint}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28'
    }
  })

  if (response.status === 404) {
    throw new NotFoundError(`GitHub API request failed: 404 ${endpoint}`)
  }
  if (!response.ok) {
    throw new Error(`GitHub API request failed: ${response.status} ${endpoint}`)
  }

  return response.json()
}

const releaseCommitPattern =
  /^chore\(release\):\s+(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s+\[/

const deployedBothPlatforms = async (run) => {
  const { jobs = [] } = await request(
    `/repos/${repository}/actions/runs/${run.id}/jobs?per_page=100`
  )
  const succeeded = (platform) =>
    jobs.some(
      (job) =>
        job.conclusion === 'success' &&
        job.name.toLowerCase().includes('deploy-beta') &&
        job.name.toLowerCase().includes(platform)
    )

  return succeeded('android') && succeeded('ios')
}

// Semantic Release pushes `chore(release): X.Y.Z [skip deploy]` to staging
// while the deploying run is still going.
const findReleaseVersion = async (run) => {
  const since = new Date(Date.parse(run.created_at) - 60_000).toISOString()
  const until = new Date(Date.parse(run.updated_at) + 60_000).toISOString()
  const commits = await request(
    `/repos/${repository}/commits?sha=staging&since=${since}&until=${until}&per_page=100`
  )

  for (const commit of commits) {
    const version = commit.commit?.message?.match(releaseCommitPattern)?.[1]
    if (version) return version
  }

  return null
}

const findAutomaticRelease = async () => {
  let runs

  try {
    runs = runIdOverride
      ? [await request(`/repos/${repository}/actions/runs/${runIdOverride}`)]
      : (
          await request(
            `/repos/${repository}/actions/workflows/staging.yml/runs?branch=staging&status=completed&per_page=${recentRuns}`
          )
        ).workflow_runs ?? []
  } catch (error) {
    // GitHub answers 404 when the token cannot see the private repository
    // (expired, or not yet approved by the organization). Keep the published
    // policy and say so once per run instead of failing every ten minutes.
    if (!(error instanceof NotFoundError)) throw error
    console.log(
      `::warning::REMIS_REPO_TOKEN cannot read ${repository} Actions. ` +
        'Renew it or approve it in the organization; the published policy is unchanged.'
    )
    return null
  }

  for (const run of runs) {
    if (run.status !== 'completed' || run.conclusion !== 'success') continue
    if (!(await deployedBothPlatforms(run))) continue

    const releaseVersion = await findReleaseVersion(run)

    if (!releaseVersion) {
      throw new Error(`No Semantic Release commit was created during staging run ${run.id}`)
    }

    return {
      releaseVersion,
      verifiedAt: new Date(run.updated_at),
      runId: run.id
    }
  }

  return null
}

const parseReleaseVersion = (releaseVersion) => {
  const match = releaseVersion.match(
    /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/
  )

  if (!match) throw new Error(`Invalid release version: ${releaseVersion}`)

  const [, majorRaw, minorRaw, patchRaw, prereleaseRaw] = match
  const major = Number(majorRaw)
  const minor = Number(minorRaw)
  const patch = Number(patchRaw)
  const prereleaseNumber = prereleaseRaw
    ? Number(prereleaseRaw.match(/\.(\d+)$/)?.[1])
    : null

  if (
    prereleaseRaw &&
    (!Number.isInteger(prereleaseNumber) ||
      prereleaseNumber < 1 ||
      prereleaseNumber > 9998)
  ) {
    throw new Error(`Invalid prerelease number in ${releaseVersion}`)
  }

  return {
    marketingVersion: `${major}.${minor}.${patch}`,
    buildNumber: String(
      major * 100_000_000 +
        minor * 1_000_000 +
        patch * 10_000 +
        (prereleaseNumber ?? 9999)
    )
  }
}

const compareSemver = (left, right) => {
  const a = left.split('.').map(Number)
  const b = right.split('.').map(Number)

  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index]
  }

  return 0
}

const findPreviousReleaseTag = async (releaseVersion) => {
  const current = releaseVersion.split('-')[0]
  const tags = await request(`/repos/${repository}/tags?per_page=100`)

  return tags
    .map((tag) => tag.name.match(/^v(\d+\.\d+\.\d+)$/)?.[1])
    .filter((version) => version && compareSemver(version, current) < 0)
    .sort(compareSemver)
    .map((version) => `v${version}`)
    .pop() ?? null
}

const readNotesAt = async (ref) => {
  try {
    const file = await request(
      `/repos/${repository}/contents/${releaseNotesPath}?ref=${encodeURIComponent(ref)}`
    )

    return Buffer.from(file.content ?? '', 'base64').toString('utf8')
  } catch (error) {
    if (error instanceof NotFoundError) return null
    throw error
  }
}

// Same limits as the app: up to five unique notes per language, 240 characters
// each. The app drops anything else, so drop it here too.
const sanitizeNotes = (raw) => {
  let parsed

  try {
    parsed = JSON.parse(raw)
  } catch {
    console.log(`Ignoring ${releaseNotesPath}: invalid JSON`)
    return null
  }

  const notes = {}

  for (const locale of ['es', 'en']) {
    const items = Array.isArray(parsed?.[locale]) ? parsed[locale] : []
    const clean = [
      ...new Set(
        items
          .filter((item) => typeof item === 'string')
          .map((item) => item.trim())
          .filter((item) => item.length > 0 && item.length <= 240)
      )
    ].slice(0, 5)

    if (clean.length) notes[locale] = clean
  }

  return Object.keys(notes).length ? notes : null
}

// Notes are taken from the release tag, and only when the file changed since
// the previous release, so a release that forgot to update them shows no list
// instead of repeating the previous release's changes.
const findReleaseNotes = async (releaseVersion) => {
  const tag = `v${releaseVersion}`
  const current = await readNotesAt(tag)

  if (current === null) {
    console.log(`No ${releaseNotesPath} at ${tag}`)
    return null
  }

  const previousTag = await findPreviousReleaseTag(releaseVersion)
  const previous = previousTag ? await readNotesAt(previousTag) : null

  if (previous !== null && previous.trim() === current.trim()) {
    console.log(`${releaseNotesPath} did not change since ${previousTag}; publishing without notes`)
    return null
  }

  return sanitizeNotes(current)
}

const addHours = (date, hours) =>
  new Date(date.getTime() + hours * 60 * 60 * 1000).toISOString()

const readPublishedPolicy = async () => {
  try {
    const response = await fetch(`${policyUrl}?requestedAt=${Date.now()}`)

    return response.ok ? await response.json() : null
  } catch {
    // A missing initial site should trigger the first deployment.
    return null
  }
}

const manualRelease = manualVersion
  ? {
      releaseVersion: manualVersion,
      verifiedAt: new Date(),
      runId: 'manual'
    }
  : null
const release = manualRelease ?? (await findAutomaticRelease())

if (!release) {
  writeOutput('changed', 'false')
  writeOutput('release-version', 'waiting-for-successful-deploy')
  writeOutput('run-id', 'none')
  console.log(
    `Automatic synchronization skipped: none of the last ${recentRuns} staging runs deployed both platforms`
  )
  process.exit(0)
}

const { marketingVersion, buildNumber } = parseReleaseVersion(
  release.releaseVersion
)
// A manual run takes the notes as JSON text in RELEASE_NOTES, the contents of
// update-policy/release-notes.json in the app repository.
const releaseNotes = manualRelease
  ? (process.env.RELEASE_NOTES?.trim() ? sanitizeNotes(process.env.RELEASE_NOTES) : null)
  : await findReleaseNotes(release.releaseVersion)
const published = await readPublishedPolicy()
const publishedRule = published?.policies?.[0]
const iosId = `ios-staging-${release.releaseVersion}`

// The grace period and expiry count from the first publication, not from the
// deploy, so a publisher that was paused does not make a policy mandatory the
// moment it resumes. Later runs keep those dates stable.
const publishedAt =
  publishedRule?.id === iosId && publishedRule.publishedAt
    ? new Date(publishedRule.publishedAt)
    : new Date()
const verifiedAt =
  release.verifiedAt.getTime() < publishedAt.getTime()
    ? release.verifiedAt
    : publishedAt

const common = {
  enabled: activate || !manualRelease,
  environment: 'staging',
  mode: 'mandatory',
  minimumVersion: marketingVersion,
  minimumBuildNumber: buildNumber,
  releaseAvailable: activate || !manualRelease,
  verifiedAt: verifiedAt.toISOString(),
  publishedAt: publishedAt.toISOString(),
  expiresAt: addHours(publishedAt, 24 * 30),
  mandatoryAfter: addHours(publishedAt, 24),
  reminderAfterHours: 24,
  presentation: 'full_screen',
  ...(releaseNotes && { releaseNotes })
}
const policy = {
  policies: [
    {
      id: iosId,
      platform: 'ios',
      channel: 'testflight',
      storeUrl: 'itms-beta://',
      ...common
    },
    {
      id: `android-staging-${release.releaseVersion}`,
      platform: 'android',
      channel: 'play_internal',
      storeUrl:
        'https://play.google.com/store/apps/details?id=com.remis.remismobile.staging',
      ...common
    }
  ]
}

const serialized = `${JSON.stringify(policy, null, 2)}\n`
const changed =
  manualRelease !== null ||
  published === null ||
  `${JSON.stringify(published, null, 2)}\n` !== serialized

fs.mkdirSync(path.dirname(outputPath), { recursive: true })
fs.writeFileSync(outputPath, serialized)
fs.writeFileSync(path.join(path.dirname(outputPath), '.nojekyll'), '')

writeOutput('changed', String(changed))
writeOutput('release-version', release.releaseVersion)
writeOutput('run-id', release.runId)

console.log(
  `${changed ? 'Prepared' : 'Already published'} ${iosId} (${buildNumber}), ` +
    `notes: ${releaseNotes ? Object.keys(releaseNotes).join('+') : 'none'}`
)
