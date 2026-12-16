#!/usr/bin/env node

// Builds public/mobile-update-production.json for a release already live in
// the stores. Run by the `Publish production policy` workflow; never on a
// schedule, because a store approval cannot be detected from a deploy run.

import fs from 'node:fs'
import path from 'node:path'

const repository = process.env.REMIS_REPOSITORY ?? 'remisapp/remis-app'
const token = process.env.REMIS_REPO_TOKEN
const version = process.env.RELEASE_VERSION?.trim() ?? ''
const mode = process.env.POLICY_MODE?.trim() || 'recommended'
const platforms = process.env.POLICY_PLATFORMS?.trim() || 'both'
const androidLive = process.env.ANDROID_LIVE === 'true'
const mandatoryAfterDays = Number(process.env.MANDATORY_AFTER_DAYS ?? '3')
const outputPath = path.resolve(
  process.env.POLICY_OUTPUT ?? 'public/mobile-update-production.json'
)
const releaseNotesPath = 'update-policy/release-notes.json'

const IOS_BUNDLE_ID = 'com.remis.remismobile'
// The app is only distributed in Nicaragua.
const STORE_COUNTRY = 'ni'
const IOS_STORE_URL = 'https://apps.apple.com/ni/app/remis/id6472225056'
const ANDROID_STORE_URL =
  'https://play.google.com/store/apps/details?id=com.remis.remismobile'
const EXPIRES_AFTER_DAYS = 60

const fail = (message) => {
  console.log(`::error::${message}`)
  process.exit(1)
}

if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`Invalid version "${version}": use X.Y.Z`)
if (!['optional', 'recommended', 'mandatory'].includes(mode)) fail(`Invalid mode "${mode}"`)
if (!['both', 'ios', 'android'].includes(platforms)) fail(`Invalid platforms "${platforms}"`)
if (mode === 'mandatory' && !(mandatoryAfterDays >= 1 && mandatoryAfterDays <= 30)) {
  fail('mandatory_after_days must be between 1 and 30')
}

const publishIos = platforms !== 'android'
const publishAndroid = platforms !== 'ios'

if (publishAndroid && !androidLive) {
  fail(
    `Confirm that ${version} is live in Google Play production (android_live), ` +
      'or publish only iOS.'
  )
}

const compareSemver = (left, right) => {
  const a = left.split('.').map(Number)
  const b = right.split('.').map(Number)

  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index]
  }

  return 0
}

// The public App Store lookup tells which version people can download. A rule
// for a version not yet live would send everyone to a store page without it.
if (publishIos) {
  const response = await fetch(
    `https://itunes.apple.com/lookup?bundleId=${IOS_BUNDLE_ID}&country=${STORE_COUNTRY}&t=${Date.now()}`
  )
  const liveVersion = response.ok
    ? (await response.json()).results?.[0]?.version
    : undefined

  if (!liveVersion) fail('Could not read the App Store version for Nicaragua')
  if (compareSemver(liveVersion, version) < 0) {
    fail(`The App Store still serves ${liveVersion}; ${version} is not live yet`)
  }
  console.log(`App Store (ni) serves ${liveVersion}`)
}

class NotFoundError extends Error {}

const request = async (endpoint) => {
  const response = await fetch(`https://api.github.com${endpoint}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28'
    }
  })

  if (response.status === 404) throw new NotFoundError(endpoint)
  if (!response.ok) throw new Error(`GitHub API request failed: ${response.status} ${endpoint}`)

  return response.json()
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

// Same limits as the app: up to five unique notes per language, 240 characters each.
const sanitizeNotes = (raw) => {
  let parsed

  try {
    parsed = JSON.parse(raw)
  } catch {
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

// Notes come from the release tag, and only when the file changed since the
// previous release tag, as in the staging policy.
const findReleaseNotes = async () => {
  if (!token) {
    console.log('REMIS_REPO_TOKEN is not set; publishing without notes')
    return null
  }

  const current = await readNotesAt(`v${version}`)

  if (current === null) {
    console.log(`No ${releaseNotesPath} at v${version}; publishing without notes`)
    return null
  }

  const tags = await request(`/repos/${repository}/tags?per_page=100`)
  const previousTag = tags
    .map((tag) => tag.name.match(/^v(\d+\.\d+\.\d+)$/)?.[1])
    .filter((tagVersion) => tagVersion && compareSemver(tagVersion, version) < 0)
    .sort(compareSemver)
    .map((tagVersion) => `v${tagVersion}`)
    .pop()
  const previous = previousTag ? await readNotesAt(previousTag) : null

  if (previous !== null && previous.trim() === current.trim()) {
    console.log(`${releaseNotesPath} did not change since ${previousTag}; publishing without notes`)
    return null
  }

  return sanitizeNotes(current)
}

const readCurrentPolicies = () => {
  try {
    const parsed = JSON.parse(fs.readFileSync(outputPath, 'utf8'))

    return Array.isArray(parsed.policies) ? parsed.policies : []
  } catch {
    return []
  }
}

const addDays = (date, days) =>
  new Date(date.getTime() + days * 24 * 60 * 60 * 1000).toISOString()

const releaseNotes = await findReleaseNotes()
const current = readCurrentPolicies()
const now = new Date()

const buildRule = (platform, channel, storeUrl) => {
  const id = `${platform}-production-${version}`
  const previous = current.find((rule) => rule.id === id)
  // Re-running for the same release keeps the first publication date, so a
  // re-run does not move the deadline.
  const publishedAt = previous?.publishedAt ? new Date(previous.publishedAt) : now

  return {
    id,
    platform,
    channel,
    storeUrl,
    enabled: true,
    environment: 'production',
    mode,
    minimumVersion: version,
    releaseAvailable: true,
    verifiedAt: now.toISOString(),
    publishedAt: publishedAt.toISOString(),
    expiresAt: addDays(publishedAt, EXPIRES_AFTER_DAYS),
    ...(mode === 'mandatory' && {
      mandatoryAfter: addDays(publishedAt, mandatoryAfterDays)
    }),
    reminderAfterHours: 24,
    presentation: 'full_screen',
    ...(releaseNotes && { releaseNotes })
  }
}

// Publishing one platform keeps the other platform's current rule.
const keep = (platform) => current.filter((rule) => rule.platform === platform)
const policies = [
  ...(publishIos ? [buildRule('ios', 'app_store', IOS_STORE_URL)] : keep('ios')),
  ...(publishAndroid
    ? [buildRule('android', 'play_production', ANDROID_STORE_URL)]
    : keep('android'))
]

fs.mkdirSync(path.dirname(outputPath), { recursive: true })
fs.writeFileSync(outputPath, `${JSON.stringify({ policies }, null, 2)}\n`)

console.log(
  `Prepared production ${version} (${mode}) for ${platforms}, ` +
    `notes: ${releaseNotes ? Object.keys(releaseNotes).join('+') : 'none'}`
)
