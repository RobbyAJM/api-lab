import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { minServerVersion as readMinServerVersion } from "./release-version.mjs";

export const DEFAULT_REQUIRED_PLATFORMS = [
  "windows-x86_64",
  "linux-x86_64",
  "darwin-x86_64",
  "darwin-aarch64",
];

/**
 * Normalizes a release tag (e.g. `v0.1.176` or `0.1.176`) into both the GitHub
 * tag name (`v0.1.176`) and the bare semver string (`0.1.176`).
 */
export function normalizeReleaseVersion(rawTag) {
  if (!rawTag || typeof rawTag !== "string") {
    throw new Error("Release tag/version is required (e.g. v0.1.176).");
  }
  const trimmed = rawTag.trim();
  const version = trimmed.replace(/^v/i, "").trim();
  if (!version) {
    throw new Error(`Invalid release tag/version: "${rawTag}"`);
  }
  const tag = /^v/i.test(trimmed) ? `v${version}` : `v${version}`;
  return { tag, version };
}

/**
 * Builds the direct GitHub Release asset download URL for a file.
 */
export function buildReleaseDownloadUrl(repo, tag, fileName) {
  if (!repo || typeof repo !== "string" || !repo.includes("/")) {
    throw new Error(`Invalid GitHub repository slug: "${repo}"`);
  }
  const encodedFile = encodeURIComponent(fileName);
  return `https://github.com/${repo}/releases/download/${tag}/${encodedFile}`;
}

/**
 * Finds the first file matching `predicate` that also has a sibling `.sig` file.
 */
export function findSignedAsset(files, predicate) {
  const fileSet = new Set(files);
  const sorted = [...files].sort((a, b) => a.localeCompare(b));
  for (const file of sorted) {
    if (file.endsWith(".sig")) continue;
    if (predicate(file) && fileSet.has(`${file}.sig`)) {
      return { assetFile: file, sigFile: `${file}.sig` };
    }
  }
  return null;
}

/**
 * Resolves Tauri v2 `latest.json` platform entries from collected release files.
 */
export function resolvePlatformEntries({
  files,
  readSig,
  repo,
  tag,
  requiredPlatforms = DEFAULT_REQUIRED_PLATFORMS,
}) {
  const platforms = {};

  const register = (key, match) => {
    if (!match) return;
    const signature = String(readSig(match.sigFile) ?? "").trim();
    if (!signature) {
      throw new Error(`Signature file "${match.sigFile}" is empty.`);
    }
    platforms[key] = {
      signature,
      url: buildReleaseDownloadUrl(repo, tag, match.assetFile),
    };
  };

  // Windows NSIS & MSI
  const winNsis = findSignedAsset(files, (f) => /-setup\.exe$/i.test(f));
  const winMsi = findSignedAsset(files, (f) => /\.msi$/i.test(f));
  register("windows-x86_64-nsis", winNsis);
  register("windows-x86_64-msi", winMsi);
  register("windows-x86_64", winNsis ?? winMsi);

  // Linux AppImage (+ optional signed deb/rpm)
  const linuxAppImage = findSignedAsset(files, (f) => /\.AppImage$/i.test(f));
  const linuxDeb = findSignedAsset(files, (f) => /\.deb$/i.test(f));
  const linuxRpm = findSignedAsset(files, (f) => /\.rpm$/i.test(f));
  register("linux-x86_64-appimage", linuxAppImage);
  register("linux-x86_64", linuxAppImage);
  register("linux-x86_64-deb", linuxDeb);
  register("linux-x86_64-rpm", linuxRpm);

  // macOS Universal (or split arch tarballs if present)
  const macUniversal = findSignedAsset(
    files,
    (f) => /universal\.app\.tar\.gz$/i.test(f)
  );
  const macX64 =
    findSignedAsset(
      files,
      (f) => /(x64|x86_64)\.app\.tar\.gz$/i.test(f) && !/linux/i.test(f)
    ) ?? macUniversal;
  const macArm64 =
    findSignedAsset(files, (f) => /(aarch64|arm64)\.app\.tar\.gz$/i.test(f)) ??
    macUniversal;

  register("darwin-x86_64", macX64);
  register("darwin-aarch64", macArm64);
  if (macUniversal) {
    register("darwin-universal", macUniversal);
  }

  const missing = requiredPlatforms.filter((key) => !platforms[key]);
  if (missing.length > 0) {
    throw new Error(
      `Missing signed updater artifacts for required platforms: ${missing.join(", ")}. Found files: ${files.join(", ")}`
    );
  }

  return platforms;
}

/**
 * Builds the complete Tauri v2 static updater manifest (`latest.json`). The updater ignores
 * `min_server_version` and hands it to the app, which warns when its server is older.
 */
export function buildUpdaterManifest({
  dir,
  tag: rawTag,
  repo,
  notes = "",
  pubDate = new Date().toISOString(),
  minServerVersion = readMinServerVersion(),
  requiredPlatforms = DEFAULT_REQUIRED_PLATFORMS,
}) {
  const { tag, version } = normalizeReleaseVersion(rawTag);
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);

  const platforms = resolvePlatformEntries({
    files: entries,
    readSig: (sigFile) => fs.readFileSync(path.join(dir, sigFile), "utf8"),
    repo,
    tag,
    requiredPlatforms,
  });

  const cleanNotes =
    typeof notes === "string" && notes.trim().length > 0
      ? notes.trim()
      : `API Lab ${tag}`;

  return {
    version,
    notes: cleanNotes,
    pub_date: pubDate,
    min_server_version: minServerVersion,
    platforms,
  };
}

/**
 * Generates and writes `latest.json` to disk.
 */
export function generateUpdaterManifestFile({
  dir,
  tag,
  repo,
  notes = "",
  notesFile = null,
  pubDate = new Date().toISOString(),
  outputPath = path.join(dir, "latest.json"),
  requiredPlatforms = DEFAULT_REQUIRED_PLATFORMS,
}) {
  let resolvedNotes = notes;
  if (!resolvedNotes && notesFile && fs.existsSync(notesFile)) {
    resolvedNotes = fs.readFileSync(notesFile, "utf8");
  }

  const manifest = buildUpdaterManifest({
    dir,
    tag,
    repo,
    notes: resolvedNotes,
    pubDate,
    requiredPlatforms,
  });

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return manifest;
}

export function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = "true";
    }
  }
  return args;
}

const isMain =
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isMain) {
  const cli = parseCliArgs(process.argv.slice(2));
  const dir = cli.dir ?? "release-assets";
  const tag = cli.tag ?? cli.version ?? process.env.RELEASE_VERSION;
  const repo = cli.repo ?? process.env.GITHUB_REPOSITORY ?? "RobbyAJM/api-lab";
  const outputPath = cli.output ?? path.join(dir, "latest.json");

  const manifest = generateUpdaterManifestFile({
    dir,
    tag,
    repo,
    notes: cli.notes ?? "",
    notesFile: cli["notes-file"] ?? null,
    pubDate: cli["pub-date"] ?? new Date().toISOString(),
    outputPath,
  });

  console.log(
    `Generated updater manifest ${outputPath} for v${manifest.version} (${Object.keys(manifest.platforms).length} platform keys)`
  );
}
