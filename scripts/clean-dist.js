/**
 * Cleans build artifacts in `dist/`.
 * By default, prunes artifacts, manifests, and unpacked directories from older versions
 * while keeping current-version outputs; pass `--all` to wipe `dist/` completely.
 *
 * Usage:
 *   node scripts/clean-dist.js         # Prune older-version artifacts
 *   npm run clean:dist                 # Remove entire dist/ directory (`--all`)
 */
const fs = require('fs');
const path = require('path');
const semver = require('semver');

const DEFAULT_DIST_DIR = path.join(__dirname, '..', 'dist');
const DEFAULT_PACKAGE_JSON = path.join(__dirname, '..', 'package.json');

const ARTIFACT_EXTENSIONS = [
  '.tar.gz',
  '.tar.xz',
  '.dmg',
  '.exe',
  '.appimage',
  '.deb',
  '.rpm',
  '.snap',
  '.zip',
  '.pkg',
  '.msi',
  '.nupkg'
];

const TRAILING_QUALIFIER_RE =
  /[-_](?:arm64|x64|amd64|x86_64|aarch64|ia32|i386|i686|armv7l|universal|mac|win|linux)$/i;

const LATEST_YML_RE = /^latest(?:-[a-z0-9-]+)?\.yml$/i;
const MAC_UNPACKED_DIR_RE = /^mac(?:-[a-z0-9-]+)?$/i;
const GENERIC_UNPACKED_DIR_RE = /-unpacked$/i;
const BUILDER_METADATA_NAMES = new Set([
  'builder-debug.yml',
  'builder-effective-config.yaml',
  '.icon-ico'
]);

function extractArtifactVersion(filename) {
  if (typeof filename !== 'string' || !filename) {
    return null;
  }

  let working = filename;
  if (working.toLowerCase().endsWith('.blockmap')) {
    working = working.slice(0, -'.blockmap'.length);
  }

  const lower = working.toLowerCase();
  const matchedExt = ARTIFACT_EXTENSIONS.find((ext) => lower.endsWith(ext));
  if (!matchedExt) {
    return null;
  }

  let stem = working.slice(0, -matchedExt.length);
  while (TRAILING_QUALIFIER_RE.test(stem)) {
    stem = stem.replace(TRAILING_QUALIFIER_RE, '');
  }

  const match = stem.match(/[-_](\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/);
  if (!match) {
    return null;
  }

  return semver.valid(match[1]) ? match[1] : null;
}

function readLatestYmlVersion(filePath) {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const match = content.match(/^version:\s*['"]?([^\s'"]+)['"]?/m);
    return match ? match[1] : null;
  } catch (_) {
    return null;
  }
}

function readAsarPackageVersion(asarPath) {
  if (!fs.existsSync(asarPath)) {
    return null;
  }
  try {
    const asar = require('@electron/asar');
    const pkgBuf = asar.extractFile(asarPath, 'package.json');
    const parsed = JSON.parse(pkgBuf.toString('utf8'));
    return typeof parsed.version === 'string' ? parsed.version : null;
  } catch (_) {
    return null;
  }
}

function readUnpackedDirVersion(dirPath, entryName) {
  if (MAC_UNPACKED_DIR_RE.test(entryName)) {
    try {
      const children = fs.readdirSync(dirPath, { withFileTypes: true });
      const appDir = children.find((c) => c.isDirectory() && c.name.endsWith('.app'));
      if (appDir) {
        const plistPath = path.join(dirPath, appDir.name, 'Contents', 'Info.plist');
        if (fs.existsSync(plistPath)) {
          const plist = fs.readFileSync(plistPath, 'utf8');
          const match = plist.match(
            /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/
          );
          if (match) {
            return match[1].trim();
          }
        }
        const macAsarVersion = readAsarPackageVersion(
          path.join(dirPath, appDir.name, 'Contents', 'Resources', 'app.asar')
        );
        if (macAsarVersion) {
          return macAsarVersion;
        }
      }
    } catch (_) {
      return null;
    }
    return null;
  }

  if (GENERIC_UNPACKED_DIR_RE.test(entryName)) {
    const asarVersion = readAsarPackageVersion(path.join(dirPath, 'resources', 'app.asar'));
    if (asarVersion) {
      return asarVersion;
    }
    const rawPkgPath = path.join(dirPath, 'resources', 'app', 'package.json');
    if (fs.existsSync(rawPkgPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(rawPkgPath, 'utf8'));
        return typeof parsed.version === 'string' ? parsed.version : null;
      } catch (_) {
        return null;
      }
    }
  }

  return null;
}

function getPathSize(targetPath) {
  try {
    const stat = fs.lstatSync(targetPath);
    if (!stat.isDirectory()) {
      return stat.size;
    }
    let total = 0;
    for (const entry of fs.readdirSync(targetPath)) {
      total += getPathSize(path.join(targetPath, entry));
    }
    return total;
  } catch (_) {
    return 0;
  }
}

function formatBytes(bytes) {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unitIdx = -1;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  return `${value.toFixed(2)} ${units[unitIdx]}`;
}

function isUnpackedDirName(name) {
  return MAC_UNPACKED_DIR_RE.test(name) || GENERIC_UNPACKED_DIR_RE.test(name);
}

function cleanDist(options = {}) {
  const distDir = options.distDir || DEFAULT_DIST_DIR;
  const mode = options.all ? 'all' : 'prune';
  const currentVersion =
    options.currentVersion || JSON.parse(fs.readFileSync(DEFAULT_PACKAGE_JSON, 'utf8')).version;

  if (!fs.existsSync(distDir)) {
    return { removed: [], kept: [], freedBytes: 0, mode, currentVersion };
  }

  if (mode === 'all') {
    const entries = fs.readdirSync(distDir);
    const freedBytes = getPathSize(distDir);
    fs.rmSync(distDir, { recursive: true, force: true });
    return { removed: entries, kept: [], freedBytes, mode, currentVersion };
  }

  const dirents = fs.readdirSync(distDir, { withFileTypes: true });
  const classified = dirents.map((dirent) => {
    const fullPath = path.join(distDir, dirent.name);
    if (dirent.isDirectory() && isUnpackedDirName(dirent.name)) {
      const version = readUnpackedDirVersion(fullPath, dirent.name);
      return { name: dirent.name, fullPath, kind: 'unpacked', version };
    }
    if (!dirent.isDirectory() && LATEST_YML_RE.test(dirent.name)) {
      const version = readLatestYmlVersion(fullPath);
      return { name: dirent.name, fullPath, kind: 'manifest', version };
    }
    if (!dirent.isDirectory()) {
      const version = extractArtifactVersion(dirent.name);
      if (version) {
        return { name: dirent.name, fullPath, kind: 'artifact', version };
      }
    }
    if (BUILDER_METADATA_NAMES.has(dirent.name)) {
      return { name: dirent.name, fullPath, kind: 'metadata', version: null };
    }
    return { name: dirent.name, fullPath, kind: 'other', version: null };
  });

  const hasCurrentVersionEntries = classified.some((item) => item.version === currentVersion);
  const removed = [];
  const kept = [];
  let freedBytes = 0;

  for (const item of classified) {
    let shouldRemove = false;
    if (item.version && item.version !== currentVersion) {
      shouldRemove = true;
    } else if (!hasCurrentVersionEntries && (item.kind === 'unpacked' || item.kind === 'metadata')) {
      shouldRemove = true;
    }

    if (shouldRemove) {
      freedBytes += getPathSize(item.fullPath);
      fs.rmSync(item.fullPath, { recursive: true, force: true });
      removed.push(item.name);
    } else {
      kept.push(item.name);
    }
  }

  return { removed, kept, freedBytes, mode, currentVersion };
}

function parseArgs(argv) {
  const options = { all: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--all') {
      options.all = true;
    } else if (arg === '--version' && argv[i + 1]) {
      options.currentVersion = argv[i + 1];
      i += 1;
    } else if (arg === '--dist' && argv[i + 1]) {
      options.distDir = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return options;
}

if (require.main === module) {
  const options = parseArgs(process.argv.slice(2));
  const result = cleanDist(options);
  if (result.mode === 'all') {
    if (result.removed.length === 0) {
      console.log('[clean-dist] dist/ is already empty.');
    } else {
      console.log(
        `[clean-dist] Cleared dist/ (${result.removed.length} item(s), freed ${formatBytes(result.freedBytes)}).`
      );
    }
  } else if (result.removed.length === 0) {
    console.log(`[clean-dist] No stale files found in dist/ for v${result.currentVersion}.`);
  } else {
    console.log(
      `[clean-dist] Removed ${result.removed.length} stale item(s) from dist/ (freed ${formatBytes(result.freedBytes)}), keeping v${result.currentVersion} artifacts.`
    );
  }
}

module.exports = {
  cleanDist,
  extractArtifactVersion,
  formatBytes,
  readLatestYmlVersion,
  readUnpackedDirVersion
};
