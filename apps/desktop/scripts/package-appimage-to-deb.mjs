#!/usr/bin/env node
/** Wrap the built AppImage into a Debian package with freedesktop desktop integration. */

import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import sharp from 'sharp'

const APP_ROOT = resolve(import.meta.dirname, '..')
const REPO_ROOT = resolve(APP_ROOT, '..', '..')
const ICON_SIZES = [16, 32, 48, 64, 128, 256, 512]
const ARTIFACT_DIR = join(APP_ROOT, '.desktop-build', 'targets', 'linux-x64', 'unsigned-artifacts')

/** Convert a product version into a dpkg-compatible version (0.3.0-rc.4 -> 0.3.0~rc.4). */
function toDebVersion(raw) {
  return raw.replace(/-/u, '~')
}

/** Locate the AppImage to wrap. */
function findAppImage(explicit) {
  if (explicit !== undefined) {
    const path = resolve(explicit)
    if (!path.endsWith('.AppImage') || !existsSync(path)) throw new Error(`AppImage not found: ${path}`)
    return path
  }
  const found = existsSync(ARTIFACT_DIR)
    ? readdirSync(ARTIFACT_DIR).filter((name) => name.endsWith('.AppImage'))
    : []
  if (found.length !== 1) {
    throw new Error(`expected exactly one AppImage in ${ARTIFACT_DIR}, found ${found.length}; pass the path explicitly`)
  }
  return join(ARTIFACT_DIR, found[0])
}

/** Fail early when a build tool is absent. */
function requireTool(name) {
  try {
    execFileSync('sh', ['-c', `command -v ${name}`], { stdio: 'ignore' })
  } catch {
    throw new Error(`required tool not found on PATH: ${name}`)
  }
}

/** Freedesktop launcher mirroring the AppImage's own template, pointing at the installed image. */
function desktopEntry() {
  return [
    '[Desktop Entry]',
    'Name=DeepSeek Harness',
    'Exec=/opt/deepseek-harness/deepseek-harness.AppImage %U',
    'Terminal=false',
    'Type=Application',
    'Icon=deepseek-harness',
    'StartupWMClass=deepseek-harness',
    'Comment=Electron desktop shell for a bundled dsh runtime and external plugins',
    'MimeType=x-scheme-handler/dsh;',
    'Categories=Development;',
    '',
  ].join('\n')
}

/** Debian control metadata. */
function controlFile(version) {
  return [
    'Package: deepseek-harness',
    `Version: ${version}`,
    'Section: utils',
    'Priority: optional',
    'Architecture: amd64',
    'Maintainer: Hangzhou DeepSeek Artificial Intelligence Co., Ltd. <support@deepseek.com>',
    'Description: DeepSeek Harness',
    ' Electron desktop shell for a bundled dsh runtime and external plugins.',
    ' Installs the self-contained AppImage under /opt/deepseek-harness.',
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

async function main() {
  requireTool('dpkg-deb')
  requireTool('fakeroot')

  const appImage = findAppImage(process.argv[2])
  const version = toDebVersion(JSON.parse(readFileSync(join(APP_ROOT, 'package.json'), 'utf8')).version)
  const outputDir = join(REPO_ROOT, 'dist')
  const debPath = join(outputDir, `deepseek-harness_${version}_amd64.deb`)
  const staging = join(APP_ROOT, '.desktop-build', 'deb-staging')

  rmSync(staging, { recursive: true, force: true })
  mkdirSync(join(staging, 'DEBIAN'), { recursive: true })
  mkdirSync(join(staging, 'opt', 'deepseek-harness'), { recursive: true })
  mkdirSync(join(staging, 'usr', 'share', 'applications'), { recursive: true })

  const installedImage = join(staging, 'opt', 'deepseek-harness', 'deepseek-harness.AppImage')
  copyFileSync(appImage, installedImage)
  chmodSync(installedImage, 0o755)

  const control = join(staging, 'DEBIAN', 'control')
  const postinst = join(staging, 'DEBIAN', 'postinst')
  const postrm = join(staging, 'DEBIAN', 'postrm')
  writeFileSync(control, controlFile(version))
  writeFileSync(postinst, REFRESH_HOOK)
  writeFileSync(postrm, REFRESH_HOOK)
  chmodSync(control, 0o644)
  chmodSync(postinst, 0o755)
  chmodSync(postrm, 0o755)

  const launcher = join(staging, 'usr', 'share', 'applications', 'deepseek-harness.desktop')
  writeFileSync(launcher, desktopEntry())
  chmodSync(launcher, 0o644)

  const iconSource = join(APP_ROOT, 'resources', 'icon.png')
  for (const size of ICON_SIZES) {
    const dir = join(staging, 'usr', 'share', 'icons', 'hicolor', `${size}x${size}`, 'apps')
    mkdirSync(dir, { recursive: true })
    await sharp(iconSource).resize(size, size).png().toFile(join(dir, 'deepseek-harness.png'))
  }
  const scalableDir = join(staging, 'usr', 'share', 'icons', 'hicolor', 'scalable', 'apps')
  mkdirSync(scalableDir, { recursive: true })
  copyFileSync(join(APP_ROOT, 'resources', 'icon.svg'), join(scalableDir, 'deepseek-harness.svg'))

  mkdirSync(outputDir, { recursive: true })
  execFileSync('fakeroot', ['dpkg-deb', '--build', '-Zgzip', staging, debPath], { stdio: 'inherit' })

  process.stdout.write(`DEB: ${debPath}\n`)
  process.stdout.write(`Install: sudo apt install ./${basename(debPath)}\n`)
}

main().catch((error) => {
  process.stderr.write(`package-appimage-to-deb: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
