#!/usr/bin/env node
// The one command: check Node, install packages when they are missing or outdated, run the app.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`Afterimage needs Node.js 22.13 or newer. You have ${process.versions.node}.\nGet it from https://nodejs.org`)
  process.exit(1)
}

const root = fileURLToPath(new URL('.', import.meta.url))
const readJson = file => JSON.parse(readFileSync(root + file, 'utf8'))
const isInstalled = ([name, version]) => {
  try { return readJson(`node_modules/${name}/package.json`).version === version } catch { return false }
}

// Under npx the packages are already in place, next to this one.
if (!/[\\/]node_modules[\\/]/.test(root) && !Object.entries(readJson('package.json').dependencies).every(isInstalled)) {
  console.log('Installing packages. This happens once.')
  const { status } = spawnSync('npm ci --omit=dev --no-audit', { cwd: root, shell: true, stdio: 'inherit' })
  if (status !== 0) {
    console.error('\nThe packages could not be installed. Check your connection, then run the same command again.')
    process.exit(1)
  }
}

if (process.argv.length === 2) {
  await import('./src/app.js')
} else {
  try {
    const { run } = await import('./src/cli.js')
    await run(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
