#!/usr/bin/env node
/**
 * One-shot Linux distribution build.
 *
 * Pipeline:
 *   1. build + package the AppImage via the repository's existing linux-x64 local target
 *   2. copy the AppImage into <repo>/dist
 *   3. wrap that same AppImage into a .deb (dpkg-deb, freedesktop integration)
 *   4. wrap that same AppImage into a .rpm (fpm bundled by electron-builder)
 *
 * Architecture:
 *   The AppImage's real ELF architecture is auto-detected; deb/rpm arch names follow it.
 *   This repo can only BUILD an x86_64 AppImage. To emit aarch64 packages, supply a
 *   prebuilt aarch64 AppImage via --appimage and pass --arch aarch64.
 *
 * Usage (from anywhere):
 *   node apps/desktop/scripts/dist-linux.mjs
 *   node apps/desktop/scripts/dist-linux.mjs --skip-build          # reuse an existing AppImage
 *   node apps/desktop/scripts/dist-linux.mjs --appimage /path/x.AppImage
 *   node apps/desktop/scripts/dist-linux.mjs --arch aarch64 --appimage /path/x-aarch64.AppImage
 *   node apps/desktop/scripts/dist-linux.mjs --check               # preflight only, no build
 *   node apps/desktop/scripts/dist-linux.mjs --no-rpm              # skip the rpm target
 *
 * rpm via fpm requires the system `rpmbuild` (Ubuntu/Debian: sudo apt install rpm).
 */

import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, join, resolve } from 'node:path'
import sharp from 'sharp'

const require = createRequire(import.meta.url)

const APP_ROOT = resolve(import.meta.dirname, '..')
const REPO_ROOT = resolve(APP_ROOT, '..', '..')
const ARTIFACT_DIR = join(APP_ROOT, '.desktop-build', 'targets', 'linux-x64', 'unsigned-artifacts')
const STAGING = join(APP_ROOT, '.desktop-build', 'system-package-staging')
const DIST = join(REPO_ROOT, 'dist')
const ICON_SIZES = [16, 32, 48, 64, 128, 256, 512]
const APP_NAME = 'deepseek-harness'
const INSTALLED_IMAGE = `/opt/${APP_NAME}/${APP_NAME}.AppImage`

/** AppImage architecture -> native package architecture names. */
const ARCH_MAP = {
  x86_64: { deb: 'amd64', rpm: 'x86_64' },
  aarch64: { deb: 'arm64', rpm: 'aarch64' },
}
/** Accepted --arch spellings. */
const ARCH_ALIASES = {
  x64: 'x86_64', amd64: 'x86_64', x86_64: 'x86_64',
  arm64: 'aarch64', aarch64: 'aarch64',
}

const argv = process.argv.slice(2)
const skipBuild = argv.includes('--skip-build')
const checkOnly = argv.includes('--check')
const wantRpm = !argv.includes('--no-rpm')
function argValue(flag) {
  const i = argv.indexOf(flag)
  return i >= 0 ? argv[i + 1] : undefined
}
const explicitAppImage = argValue('--appimage')
const archArg = argValue('--arch')

function log(step, msg) {
  process.stdout.write(`[dist:linux] ${step} ${msg}\n`)
}

/** 0.3.0-rc.4 -> 0.3.0~rc.4 (dpkg ordering: ~ sorts before the final release). */
function toDebVersion(raw) {
  return raw.replace(/-/, '~')
}

/** 0.3.0-rc.4 -> 0.3.0_rc.4 (rpm forbids '-' in the version field). */
function toRpmVersion(raw) {
  return raw.replace(/-/g, '_')
}

function requireTool(name) {
  try {
    execFileSync('sh', ['-c', `command -v ${name}`], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/** Read the ELF e_machine field of an AppImage to get its true target architecture. */
function elfArch(path) {
  try {
    const fd = openSync(path, 'r')
    const buf = Buffer.alloc(20)
    let read = 0
    try {
      read = readSync(fd, buf, 0, 20, 0)
    } finally {
      closeSync(fd)
    }
    if (read < 20 || buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) {
      return null
    }
    const littleEndian = buf[5] !== 2
    const machine = littleEndian ? buf.readUInt16LE(18) : buf.readUInt16BE(18)
    if (machine === 0x3e) return 'x86_64' // EM_X86_64
    if (machine === 0xb7) return 'aarch64' // EM_AARCH64
    return null
  } catch {
    return null
  }
}

/** Detect architecture: prefer ELF header, fall back to filename hints. */
function detectAppImageArch(path) {
  const fromElf = elfArch(path)
  if (fromElf) return fromElf
  const name = basename(path)
  if (/aarch64|arm64/iu.test(name)) return 'aarch64'
  if (/x86[_-]?64|amd64/iu.test(name)) return 'x86_64'
  return null
}

function resolveArch(explicit) {
  if (explicit === undefined) return undefined
  const key = String(explicit).toLowerCase()
  const arch = ARCH_ALIASES[key]
  if (!arch) {
    throw new Error(`unknown --arch "${explicit}"; use x86_64|amd64|x64 or aarch64|arm64`)
  }
  return arch
}

function findAppImage() {
  if (explicitAppImage !== undefined) {
    const p = resolve(explicitAppImage)
    if (!p.endsWith('.AppImage') || !existsSync(p)) throw new Error(`AppImage not found: ${p}`)
    return p
  }
  const found = existsSync(ARTIFACT_DIR)
    ? readdirSync(ARTIFACT_DIR).filter((n) => n.endsWith('.AppImage'))
    : []
  if (found.length !== 1) {
    throw new Error(
      `expected exactly one AppImage in ${ARTIFACT_DIR}, found ${found.length}; pass --appimage <path>`,
    )
  }
  return join(ARTIFACT_DIR, found[0])
}

function desktopEntry() {
  return [
    '[Desktop Entry]',
    'Name=DeepSeek Harness',
    `Exec=${INSTALLED_IMAGE} %U`,
    'Terminal=false',
    'Type=Application',
    `Icon=${APP_NAME}`,
    `StartupWMClass=${APP_NAME}`,
    'Comment=Electron desktop shell for a bundled dsh runtime and external plugins',
    'MimeType=x-scheme-handler/dsh;',
    'Categories=Development;',
    '',
  ].join('\n')
}

function debControl(version, debArch) {
  return [
    `Package: ${APP_NAME}`,
    `Version: ${version}`,
    'Section: utils',
    'Priority: optional',
    `Architecture: ${debArch}`,
    'Maintainer: Hangzhou DeepSeek Artificial Intelligence Co., Ltd. <support@deepseek.com>',
    'Description: DeepSeek Harness',
    ' Electron desktop shell for a bundled dsh runtime and external plugins.',
    ` Installs the self-contained AppImage under /opt/${APP_NAME}.`,
    '',
  ].join('\n')
}

const REFRESH_HOOK = `#!/bin/sh
set -e
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database /usr/share/applications || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -q -f -t /usr/share/icons/hicolor || true
fi
`

/** Build the shared filesystem payload: /opt/<AppImage> + freedesktop launcher + hicolor icons. */
async function preparePayload(appImage) {
  rmSync(STAGING, { recursive: true, force: true })
  mkdirSync(join(STAGING, 'opt', APP_NAME), { recursive: true })
  mkdirSync(join(STAGING, 'usr', 'share', 'applications'), { recursive: true })

  const target = join(STAGING, 'opt', APP_NAME, `${APP_NAME}.AppImage`)
  copyFileSync(appImage, target)
  chmodSync(target, 0o755)

  const launcher = join(STAGING, 'usr', 'share', 'applications', `${APP_NAME}.desktop`)
  writeFileSync(launcher, desktopEntry())
  chmodSync(launcher, 0o644)

  const iconSource = join(APP_ROOT, 'resources', 'icon.png')
  for (const size of ICON_SIZES) {
    const dir = join(STAGING, 'usr', 'share', 'icons', 'hicolor', `${size}x${size}`, 'apps')
    mkdirSync(dir, { recursive: true })
    await sharp(iconSource).resize(size, size).png().toFile(join(dir, `${APP_NAME}.png`))
  }
  const scalableDir = join(STAGING, 'usr', 'share', 'icons', 'hicolor', 'scalable', 'apps')
  mkdirSync(scalableDir, { recursive: true })
  copyFileSync(join(APP_ROOT, 'resources', 'icon.svg'), join(scalableDir, `${APP_NAME}.svg`))
}

function buildDeb(version, debArch) {
  if (!requireTool('dpkg-deb') || !requireTool('fakeroot')) {
    throw new Error('deb packaging needs dpkg-deb and fakeroot on PATH')
  }
  const debDir = join(STAGING, 'DEBIAN')
  mkdirSync(debDir, { recursive: true })
  const control = join(debDir, 'control')
  const postinst = join(debDir, 'postinst')
  const postrm = join(debDir, 'postrm')
  writeFileSync(control, debControl(version, debArch))
  writeFileSync(postinst, REFRESH_HOOK)
  writeFileSync(postrm, REFRESH_HOOK)
  chmodSync(control, 0o644)
  chmodSync(postinst, 0o755)
  chmodSync(postrm, 0o755)

  const out = join(DIST, `${APP_NAME}_${version}_${debArch}.deb`)
  execFileSync('fakeroot', ['dpkg-deb', '--build', '-Zgzip', STAGING, out], { stdio: 'inherit' })
  return out
}

async function resolveFpm() {
  // Honor an explicit local fpm, or a system fpm via USE_SYSTEM_FPM=true.
  if (process.env.CUSTOM_FPM_PATH && existsSync(process.env.CUSTOM_FPM_PATH)) {
    return process.env.CUSTOM_FPM_PATH
  }
  if (process.env.USE_SYSTEM_FPM === 'true') return 'fpm'
  try {
    const linux = require('app-builder-lib/out/toolsets/linux.js')
    return await linux.getFpmPath()
  } catch (error) {
    throw new Error(
      `could not obtain the bundled fpm (${error instanceof Error ? error.message : String(error)}). ` +
        'Set CUSTOM_FPM_PATH to a local fpm binary, or USE_SYSTEM_FPM=true if fpm is on PATH.',
    )
  }
}

async function buildRpm(version, rpmArch) {
  // fpm emits rpm by driving rpmbuild; the bundled fpm does NOT remove this system dependency.
  if (!requireTool('rpmbuild')) {
    throw new Error(
      'rpm packaging requires rpmbuild, which is not on PATH. Install it with: sudo apt install rpm  ' +
        '(then re-run, or use --no-rpm to skip).',
    )
  }
  const fpm = await resolveFpm()
  // fpm hooks must live outside the -C payload root so they are not shipped inside the package.
  const hookDir = join(APP_ROOT, '.desktop-build')
  const postinst = join(hookDir, 'rpm-postinst.sh')
  const postrm = join(hookDir, 'rpm-postrm.sh')
  writeFileSync(postinst, REFRESH_HOOK)
  writeFileSync(postrm, REFRESH_HOOK)
  chmodSync(postinst, 0o755)
  chmodSync(postrm, 0o755)

  const out = join(DIST, `${APP_NAME}-${version}-1.${rpmArch}.rpm`)
  const args = [
    '-s', 'dir', '-t', 'rpm',
    '-n', APP_NAME,
    '-v', version,
    '--iteration', '1',
    '-a', rpmArch,
    '--license', 'MIT',
    '--maintainer', 'Hangzhou DeepSeek Artificial Intelligence Co., Ltd. <support@deepseek.com>',
    '--description', 'Electron desktop shell for a bundled dsh runtime and external plugins',
    '--url', 'https://github.com/deepseek-ai/DeepSeek-Harness',
    '--after-install', postinst,
    '--after-remove', postrm,
    '-p', out,
    '-C', STAGING,
    'opt', 'usr',
  ]
  log('rpm', `invoking fpm: ${fpm} (arch=${rpmArch})`)
  execFileSync(fpm, args, { stdio: 'inherit' })
  return out
}

function sizeOf(p) {
  try {
    return `${(statSync(p).size / 1024 / 1024).toFixed(1)} MB`
  } catch {
    return '?'
  }
}

async function main() {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw new Error(`linux-x64 build host required, got ${process.platform}-${process.arch}`)
  }

  const requestedArch = resolveArch(archArg)
  const version = JSON.parse(readFileSync(join(APP_ROOT, 'package.json'), 'utf8')).version
  const debVersion = toDebVersion(version)
  const rpmVersion = toRpmVersion(version)

  // Resolve the AppImage and its true architecture, then agree on a target arch.
  let appImage = null
  let detectedArch = null
  try {
    appImage = findAppImage()
    detectedArch = detectAppImageArch(appImage)
  } catch (error) {
    if (!checkOnly) throw error
  }
  const targetArch = requestedArch ?? detectedArch ?? 'x86_64'
  const archCfg = ARCH_MAP[targetArch]
  if (!archCfg) throw new Error(`unsupported target architecture: ${targetArch}`)

  log('info', `version=${version}  deb=${debVersion}  rpm=${rpmVersion}  arch=${targetArch}`)
  if (requestedArch && detectedArch && requestedArch !== detectedArch) {
    throw new Error(
      `--arch ${requestedArch} conflicts with the AppImage's real architecture (${detectedArch}); ` +
        'refusing to build a mislabeled package. Supply a matching --appimage.',
    )
  }
  if (detectedArch && !ARCH_MAP[detectedArch]) {
    throw new Error(`unrecognized AppImage architecture: ${detectedArch}`)
  }

  if (checkOnly) {
    log('check', `dpkg-deb=${requireTool('dpkg-deb')} fakeroot=${requireTool('fakeroot')} 7z=${requireTool('7z')}`)
    const customFpm = process.env.CUSTOM_FPM_PATH
    const systemFpm = process.env.USE_SYSTEM_FPM === 'true' && requireTool('fpm')
    let fpmState = 'will be downloaded by electron-builder on first real build'
    if (customFpm) fpmState = existsSync(customFpm) ? `CUSTOM_FPM_PATH=${customFpm}` : `CUSTOM_FPM_PATH missing: ${customFpm}`
    else if (systemFpm) fpmState = 'system fpm (USE_SYSTEM_FPM=true)'
    log('check', `fpm=${fpmState}`)
    log('check', `rpmbuild=${requireTool('rpmbuild')} (${wantRpm ? 'rpm target enabled' : 'rpm target disabled via --no-rpm'})`)
    log('check', `AppImage=${appImage ?? 'NOT FOUND'}`)
    log('check', `AppImage arch=${detectedArch ?? 'unknown'}  -> deb=${archCfg.deb} rpm=${archCfg.rpm}`)
    log('check', 'preflight done; no build, no download performed')
    return
  }

  mkdirSync(DIST, { recursive: true })

  // This repo's build chain only produces an x86_64 AppImage. Reuse explicit/prebuilt images;
  // aarch64 must be supplied via --appimage (set --skip-build to make the intent explicit).
  const reuseImage = skipBuild || explicitAppImage !== undefined
  if (reuseImage) {
    log('build', `skipped (${explicitAppImage !== undefined ? '--appimage provided' : '--skip-build'})`)
  } else if (targetArch === 'x86_64') {
    log('build', 'running pnpm run package:desktop:linux:x64:local (this includes the full compile)')
    execFileSync('pnpm', ['run', 'package:desktop:linux:x64:local'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
    })
    appImage = findAppImage()
  } else {
    throw new Error(
      'this repository can only BUILD an x86_64 AppImage. To produce aarch64 packages, ' +
        'supply a prebuilt aarch64 AppImage: --arch aarch64 --appimage /path/to/app-aarch64.AppImage',
    )
  }

  const finalArch = detectAppImageArch(appImage)
  if (!finalArch || !ARCH_MAP[finalArch]) {
    throw new Error(`could not determine a valid AppImage architecture for ${appImage} (got ${finalArch})`)
  }
  if (requestedArch && requestedArch !== finalArch) {
    throw new Error(`--arch ${requestedArch} conflicts with AppImage architecture ${finalArch}`)
  }
  const finalCfg = ARCH_MAP[finalArch]
  log('appimage', `arch=${finalArch} -> deb=${finalCfg.deb} rpm=${finalCfg.rpm}`)

  const appImageOut = join(DIST, basename(appImage))
  copyFileSync(appImage, appImageOut)
  log('appimage', `${appImageOut} (${sizeOf(appImageOut)})`)

  await preparePayload(appImage)

  log('deb', `packing with fakeroot dpkg-deb (arch=${finalCfg.deb}) ...`)
  const debOut = buildDeb(debVersion, finalCfg.deb)
  log('deb', `${debOut} (${sizeOf(debOut)})`)

  if (wantRpm) {
    log('rpm', 'packing with fpm ...')
    const rpmOut = await buildRpm(rpmVersion, finalCfg.rpm)
    log('rpm', `${rpmOut} (${sizeOf(rpmOut)})`)
  } else {
    log('rpm', 'skipped (--no-rpm)')
  }

  log('done', 'artifacts in ' + DIST)
  for (const name of readdirSync(DIST)) {
    if (/\.(AppImage|deb|rpm)$/iu.test(name)) process.stdout.write(`  - ${name}\n`)
  }
}

main().catch((error) => {
  process.stderr.write(`dist:linux failed: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
