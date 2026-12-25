import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildReleaseDownloadUrl,
  generateUpdaterManifestFile,
  normalizeReleaseVersion,
  parseCliArgs,
  resolvePlatformEntries,
} from "./generate-updater-manifest.mjs";
import { minServerVersion } from "./release-version.mjs";

describe("generate-updater-manifest", () => {
  it("normalizes tags with or without leading v", () => {
    assert.deepEqual(normalizeReleaseVersion("v0.1.176"), {
      tag: "v0.1.176",
      version: "0.1.176",
    });
    assert.deepEqual(normalizeReleaseVersion("0.1.176"), {
      tag: "v0.1.176",
      version: "0.1.176",
    });
    assert.throws(() => normalizeReleaseVersion(""));
    assert.throws(() => normalizeReleaseVersion("v"));
  });

  it("builds properly encoded GitHub Release asset URLs", () => {
    assert.equal(
      buildReleaseDownloadUrl(
        "RobbyAJM/api-lab",
        "v0.1.176",
        "API.Lab_0.1.176_x64-setup.exe"
      ),
      "https://github.com/RobbyAJM/api-lab/releases/download/v0.1.176/API.Lab_0.1.176_x64-setup.exe"
    );
    assert.throws(() => buildReleaseDownloadUrl("invalid-repo", "v0.1.176", "a.exe"));
  });

  it("maps Windows NSIS/MSI, Linux AppImage/deb/rpm, and macOS Universal signed assets", () => {
    const sigs = {
      "API.Lab_0.1.176_x64-setup.exe.sig": "sig-nsis\n",
      "API.Lab_0.1.176_x64_en-US.msi.sig": "sig-msi\n",
      "API.Lab_0.1.176_amd64.AppImage.sig": "sig-appimage\n",
      "API.Lab_0.1.176_amd64.deb.sig": "sig-deb\n",
      "API.Lab_0.1.176_universal.app.tar.gz.sig": "sig-macos\n",
    };

    const files = [
      "API.Lab_0.1.176_x64-setup.exe",
      "API.Lab_0.1.176_x64-setup.exe.sig",
      "API.Lab_0.1.176_x64_en-US.msi",
      "API.Lab_0.1.176_x64_en-US.msi.sig",
      "API.Lab_0.1.176_amd64.AppImage",
      "API.Lab_0.1.176_amd64.AppImage.sig",
      "API.Lab_0.1.176_amd64.deb",
      "API.Lab_0.1.176_amd64.deb.sig",
      "API.Lab_0.1.176-1.x86_64.rpm",
      "API.Lab_0.1.176_universal.dmg",
      "API.Lab_0.1.176_universal.app.tar.gz",
      "API.Lab_0.1.176_universal.app.tar.gz.sig",
    ];

    const platforms = resolvePlatformEntries({
      files,
      readSig: (name) => sigs[name],
      repo: "RobbyAJM/api-lab",
      tag: "v0.1.176",
    });

    assert.equal(platforms["windows-x86_64-nsis"].signature, "sig-nsis");
    assert.equal(platforms["windows-x86_64-msi"].signature, "sig-msi");
    assert.equal(platforms["windows-x86_64"].signature, "sig-nsis");
    assert.equal(platforms["linux-x86_64-appimage"].signature, "sig-appimage");
    assert.equal(platforms["linux-x86_64"].signature, "sig-appimage");
    assert.equal(platforms["linux-x86_64-deb"].signature, "sig-deb");
    assert.equal(platforms["linux-x86_64-rpm"], undefined);
    assert.equal(platforms["darwin-x86_64"].signature, "sig-macos");
    assert.equal(platforms["darwin-aarch64"].signature, "sig-macos");
    assert.equal(platforms["darwin-universal"].signature, "sig-macos");
  });

  it("throws when a required platform signature is missing or empty", () => {
    assert.throws(
      () =>
        resolvePlatformEntries({
          files: ["API.Lab_0.1.176_x64-setup.exe"],
          readSig: () => "",
          repo: "RobbyAJM/api-lab",
          tag: "v0.1.176",
        }),
      /Missing signed updater artifacts/
    );

    assert.throws(
      () =>
        resolvePlatformEntries({
          files: [
            "API.Lab_0.1.176_x64-setup.exe",
            "API.Lab_0.1.176_x64-setup.exe.sig",
          ],
          readSig: () => "   ",
          repo: "RobbyAJM/api-lab",
          tag: "v0.1.176",
        }),
      /is empty/
    );
  });

  it("generates latest.json on disk with notes from notesFile", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "updater-manifest-test-"));
    try {
      const assetsDir = path.join(tmpDir, "assets");
      fs.mkdirSync(assetsDir, { recursive: true });

      const fixtures = [
        ["API.Lab_0.1.176_x64-setup.exe", "nsis-sig"],
        ["API.Lab_0.1.176_x64_en-US.msi", "msi-sig"],
        ["API.Lab_0.1.176_amd64.AppImage", "appimage-sig"],
        ["API.Lab_0.1.176_universal.app.tar.gz", "macos-sig"],
      ];

      for (const [file, sig] of fixtures) {
        fs.writeFileSync(path.join(assetsDir, file), "binary");
        fs.writeFileSync(path.join(assetsDir, `${file}.sig`), `${sig}\n`);
      }

      const notesFile = path.join(tmpDir, "notes.txt");
      fs.writeFileSync(notesFile, "- Added daily auto-update check\n- Added Update tab\n");

      const outputPath = path.join(assetsDir, "latest.json");
      const manifest = generateUpdaterManifestFile({
        dir: assetsDir,
        tag: "v0.1.176",
        repo: "RobbyAJM/api-lab",
        notesFile,
        pubDate: "2026-12-02T03:00:00.000Z",
        outputPath,
      });

      assert.equal(manifest.version, "0.1.176");
      assert.equal(manifest.pub_date, "2026-12-02T03:00:00.000Z");
      assert.equal(manifest.min_server_version, minServerVersion());
      assert.match(manifest.notes, /Added daily auto-update check/);

      const onDisk = JSON.parse(fs.readFileSync(outputPath, "utf8"));
      assert.equal(
        onDisk.platforms["windows-x86_64"].url,
        "https://github.com/RobbyAJM/api-lab/releases/download/v0.1.176/API.Lab_0.1.176_x64-setup.exe"
      );
      assert.equal(
        onDisk.platforms["darwin-aarch64"].url,
        "https://github.com/RobbyAJM/api-lab/releases/download/v0.1.176/API.Lab_0.1.176_universal.app.tar.gz"
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("parses CLI arguments cleanly", () => {
    assert.deepEqual(
      parseCliArgs([
        "--dir",
        "release-assets",
        "--tag",
        "v0.1.176",
        "--repo",
        "RobbyAJM/api-lab",
      ]),
      {
        dir: "release-assets",
        tag: "v0.1.176",
        repo: "RobbyAJM/api-lab",
      }
    );
  });
});
