import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveSdkDllPath, validateSdkVersion } from "./resolve-sdk.mjs";

const IDENTIFIER_PATTERN = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
const LANGUAGE_TAG_PATTERN = /^[A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const TAG_PATTERN = /^[A-Za-z0-9._-]+$/;
const REPO_SLUG_PATTERN = /^[^/\s]+\/[^/\s]+$/;
const INT32_MAX = 2_147_483_647;

// Matches Everywhere.Common.SemanticVersion.ParseRegex exactly.
const SEMANTIC_VERSION_PATTERN = /^([0-9]+)(?:\.([0-9]+)(?:\.([0-9]+)(?:\.([0-9]+))?)?)?(?:-([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*))?(?:\+([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*))?$/;

const ALLOWED_REGISTRY_KEYS = new Set([
  "$schema",
  "format",
  "id",
  "sdkVersion",
  "githubRepo",
  "cnbRepo",
  "indexReleaseTag",
  "title",
  "description",
  "mirrors",
  "metadata",
]);

const ALLOWED_MOD_KEYS = new Set([
  "$schema",
  "id",
  "category",
  "labels",
  "keywords",
  "sortValues",
  "isDefaultEnabled",
  "versions",
]);

const ALLOWED_VERSION_KEYS = new Set([
  "version",
  "sourceUrl",
  "sha256",
  "publishedAt",
  "channels",
]);

function parseArgs(argv) {
  const options = {
    repoRoot: process.cwd(),
    outputDir: "dist",
    cacheDir: ".cache/packages",
    privateKeyPath: null,
    summaryPath: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--repo-root":
        options.repoRoot = argv[++i];
        break;
      case "--output":
        options.outputDir = argv[++i];
        break;
      case "--cache":
        options.cacheDir = argv[++i];
        break;
      case "--private-key":
        options.privateKeyPath = argv[++i] || null;
        break;
      case "--summary":
        options.summaryPath = argv[++i] || null;
        break;
      default:
        throw new Error(`Unknown argument '${arg}'.`);
    }
  }

  options.repoRoot = path.resolve(options.repoRoot);
  options.outputDir = path.resolve(options.repoRoot, options.outputDir);
  options.cacheDir = path.resolve(options.repoRoot, options.cacheDir);
  if (options.privateKeyPath) {
    options.privateKeyPath = path.resolve(options.privateKeyPath);
  }
  if (options.summaryPath) {
    options.summaryPath = path.resolve(options.repoRoot, options.summaryPath);
  }

  return options;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertAllowedKeys(obj, allowedKeys, label) {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`${label} contains unsupported property '${key}'.`);
    }
  }
}

function resolvePathInside(baseDir, ...segments) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, ...segments);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Resolved path '${resolvedTarget}' escapes allowed root '${resolvedBase}'.`);
  }
  return resolvedTarget;
}

function readJsonFile(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`${label} does not exist: ${filePath}`);
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

/**
 * Parses and normalizes a version string using Everywhere's `SemanticVersion` rules
 * (`1..4` non-negative 32-bit components, optional `-prerelease`, optional `+metadata`).
 * Rejects any path separators, traversal tokens, whitespace, or malformed components before I/O.
 */
export function parseAndNormalizeSemanticVersion(rawVersion, contextLabel = "version") {
  if (typeof rawVersion !== "string" || rawVersion.length === 0) {
    throw new Error(`${contextLabel} must be a non-empty string.`);
  }
  if (/[\s/\\]/.test(rawVersion) || rawVersion.includes("..")) {
    throw new Error(`${contextLabel} '${rawVersion}' contains disallowed path or whitespace characters.`);
  }

  const match = SEMANTIC_VERSION_PATTERN.exec(rawVersion);
  if (!match) {
    throw new Error(`${contextLabel} '${rawVersion}' is not a valid Everywhere SemanticVersion.`);
  }

  const numbers = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    const part = match[i + 1];
    if (part !== undefined) {
      const parsed = Number(part);
      if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > INT32_MAX) {
        throw new Error(`${contextLabel} '${rawVersion}' has out-of-range numeric component '${part}'.`);
      }
      numbers[i] = parsed;
    }
  }

  const [major, minor, build, revision] = numbers;
  const baseNumbers = revision !== 0 ? `${major}.${minor}.${build}.${revision}` : `${major}.${minor}.${build}`;

  const suffix = match[5];
  if (!suffix) {
    return baseNumbers;
  }

  const normalizedLabels = suffix.split(".").map((label) => {
    if (/^[0-9]+$/.test(label)) {
      const trimmed = label.replace(/^0+/, "");
      return trimmed.length > 0 ? trimmed : "0";
    }
    return label.toLowerCase();
  });

  return `${baseNumbers}-${normalizedLabels.join(".")}`;
}

function validateReleaseTag(tag, contextLabel) {
  if (typeof tag !== "string" || !TAG_PATTERN.test(tag) || tag === "." || tag === ".." || tag.includes("..")) {
    throw new Error(`${contextLabel} has invalid release tag '${tag}'.`);
  }
}

function validateLocalizedMap(map, label) {
  if (!isPlainObject(map) || Object.keys(map).length === 0) {
    throw new Error(`${label} must be a non-empty localization object.`);
  }
  const seenLower = new Set();
  for (const [lang, value] of Object.entries(map)) {
    if (!LANGUAGE_TAG_PATTERN.test(lang)) {
      throw new Error(`${label} contains invalid BCP-47 language tag '${lang}'.`);
    }
    const lower = lang.toLowerCase();
    if (seenLower.has(lower)) {
      throw new Error(`${label} contains duplicate language tag differing only by case: '${lang}'.`);
    }
    seenLower.add(lower);
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new Error(`${label}.${lang} must be a non-empty string.`);
    }
  }
}

function validateSourceUrl(rawUrl, contextLabel, allowLocalhostHttp) {
  if (typeof rawUrl !== "string") {
    throw new Error(`${contextLabel} URL must be a string.`);
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`${contextLabel} has invalid URL '${rawUrl}'.`);
  }

  if (parsed.username || parsed.password) {
    throw new Error(`${contextLabel} URL must not contain credentials.`);
  }

  if (parsed.protocol === "https:") {
    return parsed.toString();
  }

  if (
    allowLocalhostHttp
    && parsed.protocol === "http:"
    && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1")
  ) {
    return parsed.toString();
  }

  throw new Error(`${contextLabel} URL must use HTTPS (got '${parsed.protocol}'): ${rawUrl}`);
}

function hasReservedBrandNamespace(modId) {
  if (modId.includes("sylinko")) {
    return true;
  }

  return (
    modId === "everywhere"
    || modId.startsWith("everywhere.")
    || modId.startsWith("everywhere-")
    || modId.startsWith("everywhere_")
  );
}

function validateRegistryConfig(registry, allowLocalhostHttp) {
  if (!isPlainObject(registry)) {
    throw new Error("registry.json must be a JSON object.");
  }
  assertAllowedKeys(registry, ALLOWED_REGISTRY_KEYS, "registry.json");

  if (registry.format !== 1) {
    throw new Error(`Unsupported registry.json format '${registry.format}'; expected 1.`);
  }
  if (typeof registry.id !== "string" || !IDENTIFIER_PATTERN.test(registry.id)) {
    throw new Error(`Invalid registry id '${registry.id}'.`);
  }
  validateSdkVersion(registry.sdkVersion, "registry.json sdkVersion");
  if (typeof registry.githubRepo !== "string" || !REPO_SLUG_PATTERN.test(registry.githubRepo)) {
    throw new Error(`registry.json has invalid githubRepo '${registry.githubRepo}'.`);
  }
  if (typeof registry.cnbRepo !== "string" || !REPO_SLUG_PATTERN.test(registry.cnbRepo)) {
    throw new Error(`registry.json has invalid cnbRepo '${registry.cnbRepo}'.`);
  }
  validateReleaseTag(registry.indexReleaseTag, "registry.indexReleaseTag");

  validateLocalizedMap(registry.title, "registry.title");
  validateLocalizedMap(registry.description, "registry.description");

  if (!Array.isArray(registry.mirrors)) {
    throw new Error("registry.mirrors must be an array.");
  }
  for (const mirror of registry.mirrors) {
    validateSourceUrl(mirror, "registry.mirrors[]", allowLocalhostHttp);
  }

  if (!isPlainObject(registry.metadata)) {
    throw new Error("registry.metadata must be an object.");
  }
  assertAllowedKeys(registry.metadata, new Set(["categories", "labels", "sortKeys"]), "registry.metadata");

  for (const section of ["categories", "labels", "sortKeys"]) {
    if (!isPlainObject(registry.metadata[section])) {
      throw new Error(`registry.metadata.${section} must be an object.`);
    }
  }

  for (const [catId, decl] of Object.entries(registry.metadata.categories)) {
    if (!isPlainObject(decl)) {
      throw new Error(`registry.metadata.categories.${catId} must be an object.`);
    }
    assertAllowedKeys(decl, new Set(["title"]), `registry.metadata.categories.${catId}`);
    validateLocalizedMap(decl.title, `registry.metadata.categories.${catId}.title`);
  }
  for (const [labelId, decl] of Object.entries(registry.metadata.labels)) {
    if (!isPlainObject(decl)) {
      throw new Error(`registry.metadata.labels.${labelId} must be an object.`);
    }
    assertAllowedKeys(decl, new Set(["title"]), `registry.metadata.labels.${labelId}`);
    validateLocalizedMap(decl.title, `registry.metadata.labels.${labelId}.title`);
  }
  for (const [sortId, decl] of Object.entries(registry.metadata.sortKeys)) {
    if (!isPlainObject(decl)) {
      throw new Error(`registry.metadata.sortKeys.${sortId} must be an object.`);
    }
    assertAllowedKeys(decl, new Set(["title", "order"]), `registry.metadata.sortKeys.${sortId}`);
    validateLocalizedMap(decl.title, `registry.metadata.sortKeys.${sortId}.title`);
    if (decl.order !== undefined && decl.order !== "asc" && decl.order !== "desc") {
      throw new Error(`registry.metadata.sortKeys.${sortId}.order must be 'asc' or 'desc'.`);
    }
  }
}

function loadAndValidateMods(repoRoot, registry, allowLocalhostHttp) {
  const modsDir = path.join(repoRoot, "mods");
  if (!fs.existsSync(modsDir)) {
    return [];
  }

  const categories = new Set(Object.keys(registry.metadata.categories));
  const labels = new Set(Object.keys(registry.metadata.labels));
  const sortKeys = new Set(Object.keys(registry.metadata.sortKeys));
  const seenGlobalTags = new Set();
  const indexTagLower = registry.indexReleaseTag.toLowerCase();

  const modFolders = fs
    .readdirSync(modsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const loaded = [];
  for (const folder of modFolders) {
    if (!IDENTIFIER_PATTERN.test(folder)) {
      throw new Error(`Mod folder 'mods/${folder}' does not match identifier rules.`);
    }

    const manifestPath = resolvePathInside(modsDir, folder, "mod.json");
    const mod = readJsonFile(manifestPath, `mods/${folder}/mod.json`);
    if (!isPlainObject(mod)) {
      throw new Error(`mods/${folder}/mod.json must be a JSON object.`);
    }
    assertAllowedKeys(mod, ALLOWED_MOD_KEYS, `mods/${folder}/mod.json`);

    if (mod.id !== folder) {
      throw new Error(`mods/${folder}/mod.json declares id '${mod.id}' which does not match folder name '${folder}'.`);
    }

    if (mod.category !== undefined) {
      if (typeof mod.category !== "string" || !categories.has(mod.category)) {
        throw new Error(`mods/${folder}/mod.json references undeclared category '${mod.category}'.`);
      }
    }

    if (mod.labels !== undefined) {
      if (!Array.isArray(mod.labels)) {
        throw new Error(`mods/${folder}/mod.json labels must be an array.`);
      }
      const seenLabels = new Set();
      for (const label of mod.labels) {
        if (typeof label !== "string" || !labels.has(label)) {
          throw new Error(`mods/${folder}/mod.json references undeclared label '${label}'.`);
        }
        if (seenLabels.has(label)) {
          throw new Error(`mods/${folder}/mod.json contains duplicate label '${label}'.`);
        }
        seenLabels.add(label);
      }
    }

    if (mod.keywords !== undefined) {
      if (!Array.isArray(mod.keywords)) {
        throw new Error(`mods/${folder}/mod.json keywords must be an array.`);
      }
      for (const kw of mod.keywords) {
        if (typeof kw !== "string" || kw.trim().length === 0) {
          throw new Error(`mods/${folder}/mod.json keywords must contain only non-empty strings.`);
        }
      }
    }

    if (mod.sortValues !== undefined) {
      if (!isPlainObject(mod.sortValues)) {
        throw new Error(`mods/${folder}/mod.json sortValues must be an object.`);
      }
      for (const [sortKey, metric] of Object.entries(mod.sortValues)) {
        if (!sortKeys.has(sortKey)) {
          throw new Error(`mods/${folder}/mod.json references undeclared sortValue '${sortKey}'.`);
        }
        if (metric !== null && (typeof metric !== "number" || !Number.isFinite(metric))) {
          throw new Error(`mods/${folder}/mod.json sortValues.${sortKey} must be a finite number or null.`);
        }
      }
    }

    if (mod.isDefaultEnabled !== undefined && typeof mod.isDefaultEnabled !== "boolean") {
      throw new Error(`mods/${folder}/mod.json isDefaultEnabled must be a boolean.`);
    }

    if (!Array.isArray(mod.versions) || mod.versions.length === 0) {
      throw new Error(`mods/${folder}/mod.json must declare at least one version.`);
    }

    const seenNormalizedVersions = new Set();
    const seenChannels = new Set();
    const normalizedVersions = [];

    for (const ver of mod.versions) {
      if (!isPlainObject(ver)) {
        throw new Error(`mods/${folder}/mod.json versions entries must be objects.`);
      }
      assertAllowedKeys(ver, ALLOWED_VERSION_KEYS, `mods/${folder}/mod.json version entry`);

      const normalizedVersion = parseAndNormalizeSemanticVersion(ver.version, `mods/${folder} version`);
      if (seenNormalizedVersions.has(normalizedVersion)) {
        throw new Error(`mods/${folder}/mod.json contains duplicate or equivalent version '${ver.version}' (normalized: '${normalizedVersion}').`);
      }
      seenNormalizedVersions.add(normalizedVersion);

      validateSourceUrl(ver.sourceUrl, `mods/${folder}@${ver.version}`, allowLocalhostHttp);
      if (typeof ver.sha256 !== "string" || !SHA256_PATTERN.test(ver.sha256)) {
        throw new Error(`mods/${folder}@${ver.version} must specify a 64-character lowercase hex sha256.`);
      }

      if (ver.publishedAt !== undefined && (!Number.isSafeInteger(ver.publishedAt) || ver.publishedAt < 0)) {
        throw new Error(`mods/${folder}@${ver.version} publishedAt must be a non-negative integer.`);
      }

      if (ver.channels !== undefined) {
        if (!Array.isArray(ver.channels)) {
          throw new Error(`mods/${folder}@${ver.version} channels must be an array.`);
        }
        for (const ch of ver.channels) {
          if (typeof ch !== "string" || ch.trim().length === 0) {
            throw new Error(`mods/${folder}@${ver.version} channels must contain non-empty strings.`);
          }
          if (seenChannels.has(ch)) {
            throw new Error(`mods/${folder}/mod.json assigns channel '${ch}' to multiple versions.`);
          }
          seenChannels.add(ch);
        }
      }

      // Official registry always derives immutable release tags deterministically.
      const releaseTag = `${mod.id}-${normalizedVersion}`;
      validateReleaseTag(releaseTag, `mods/${folder}@${normalizedVersion}`);
      const tagLower = releaseTag.toLowerCase();
      if (tagLower === indexTagLower) {
        throw new Error(`Derived release tag '${releaseTag}' conflicts with rolling indexReleaseTag '${registry.indexReleaseTag}'.`);
      }
      if (seenGlobalTags.has(tagLower)) {
        throw new Error(`Duplicate release tag '${releaseTag}' across registry mods.`);
      }
      seenGlobalTags.add(tagLower);

      normalizedVersions.push({
        ...ver,
        normalizedVersion,
        releaseTag,
      });
    }

    loaded.push({
      mod: {
        ...mod,
        versions: normalizedVersions,
      },
      isReservedNamespace: hasReservedBrandNamespace(mod.id),
    });
  }

  return loaded;
}

function sha256Hex(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

async function tryDownloadVerified(
  url,
  destinationPath,
  expectedSha256,
  { tolerateNotFound = false, timeoutMs = 120_000 } = {},
) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (tolerateNotFound && response.status === 404) {
    await response.body?.cancel?.().catch(() => {});
    return false;
  }

  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`Download failed (${response.status} ${response.statusText}) for ${url}`);
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  const actualSha256 = crypto.createHash("sha256").update(buffer).digest("hex");
  if (actualSha256 !== expectedSha256) {
    throw new Error(`SHA-256 mismatch for ${url}: expected ${expectedSha256}, got ${actualSha256}.`);
  }

  fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
  const tempPath = `${destinationPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tempPath, buffer);
    fs.renameSync(tempPath, destinationPath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
  return true;
}

async function resolvePackageArchive({ modId, versionSpec, registry, cacheDir, allowLocalhostHttp = false }) {
  const tag = versionSpec.releaseTag;
  const normalizedVersion = versionSpec.normalizedVersion;
  const archiveName = `${modId}-${normalizedVersion}.zip`;
  const cachedPath = resolvePathInside(cacheDir, modId, normalizedVersion, archiveName);

  if (fs.existsSync(cachedPath)) {
    const cachedDigest = sha256Hex(cachedPath);
    if (cachedDigest === versionSpec.sha256) {
      return { path: cachedPath, tag, normalizedVersion, archiveName, source: "cache" };
    }
    fs.rmSync(cachedPath, { force: true });
  }

  // Fallback to self-hosted GitHub Release first so already-published historical versions
  // survive upstream author repo deletions or force-pushes.
  if (registry.githubRepo && !allowLocalhostHttp) {
    const mirrorUrl = `https://github.com/${registry.githubRepo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(archiveName)}`;
    try {
      const ok = await tryDownloadVerified(mirrorUrl, cachedPath, versionSpec.sha256, {
        tolerateNotFound: true,
        timeoutMs: 15_000,
      });
      if (ok) {
        return { path: cachedPath, tag, normalizedVersion, archiveName, source: "registry-release" };
      }
    } catch {
      // Fall through to upstream sourceUrl on transient mirror errors or re-seeded assets.
    }
  }

  await tryDownloadVerified(versionSpec.sourceUrl, cachedPath, versionSpec.sha256, { tolerateNotFound: false });
  return { path: cachedPath, tag, normalizedVersion, archiveName, source: "upstream" };
}

function guessContentType(fileName) {
  const ext = path.extname(fileName).toLowerCase();
  switch (ext) {
    case ".zip":
      return "application/zip";
    case ".json":
      return "application/json";
    case ".md":
      return "text/markdown; charset=utf-8";
    default:
      return "text/plain; charset=utf-8";
  }
}

function collectPublishPlan({ registry, builtIndex, siteDir, resolvedArchives }) {
  const archiveMap = new Map();
  for (const item of resolvedArchives) {
    archiveMap.set(`${item.modId}@${item.normalizedVersion}`, item);
  }

  const releaseAssetsRoot = path.join(siteDir, "release-assets");
  const versionReleases = [];
  for (const modEntry of builtIndex.mods ?? []) {
    for (const verEntry of modEntry.versions ?? []) {
      const normalized = parseAndNormalizeSemanticVersion(verEntry.version, `${modEntry.id} index version`);
      const resolved = archiveMap.get(`${modEntry.id}@${normalized}`);
      if (!resolved) {
        throw new Error(`Internal error: missing resolved archive mapping for ${modEntry.id}@${verEntry.version}.`);
      }

      const tag = resolved.tag;
      const assets = [];
      const seenAssetNames = new Set();

      const addAsset = (filePath, assetName) => {
        if (seenAssetNames.has(assetName)) return;
        if (!fs.existsSync(filePath)) {
          throw new Error(`Expected release asset does not exist: ${filePath}`);
        }
        seenAssetNames.add(assetName);
        const stat = fs.statSync(filePath);
        assets.push({
          name: assetName,
          path: filePath,
          size: stat.size,
          sha256: sha256Hex(filePath),
          contentType: guessContentType(assetName),
        });
      };

      addAsset(resolved.path, resolved.archiveName);

      const docRefs = [
        ...Object.values(verEntry.readme ?? {}),
        ...(verEntry.licenseUrl ? [verEntry.licenseUrl] : []),
        ...(verEntry.thirdPartyLicenseUrls ?? []),
      ];

      for (const ref of docRefs) {
        const expectedPrefix = `../${encodeURIComponent(tag)}/`;
        if (!ref.startsWith(expectedPrefix)) {
          throw new Error(`Unexpected relative doc ref '${ref}' for tag '${tag}'.`);
        }
        const assetName = decodeURIComponent(ref.slice(expectedPrefix.length));
        const extractedPath = resolvePathInside(releaseAssetsRoot, tag, assetName);
        addAsset(extractedPath, assetName);
      }

      versionReleases.push({
        tag,
        modId: modEntry.id,
        version: verEntry.version,
        normalizedVersion: normalized,
        assets,
      });
    }
  }

  const indexPath = path.join(siteDir, "index.json");
  return {
    format: 1,
    githubRepo: registry.githubRepo,
    cnbRepo: registry.cnbRepo,
    indexReleaseTag: registry.indexReleaseTag,
    index: {
      name: "index.json",
      path: indexPath,
      size: fs.statSync(indexPath).size,
      sha256: sha256Hex(indexPath),
      contentType: "application/json",
    },
    releases: versionReleases,
  };
}

function writeSummary({ summaryPath, builtIndex, mods, publishPlan, signed }) {
  if (!summaryPath) return;

  const lines = [
    `## Everywhere Mod Registry Build (${signed ? "Signed" : "Unsigned Dry-Run"})`,
    "",
    `- **Index ID**: \`${builtIndex.id}\``,
    `- **Mods**: ${builtIndex.mods?.length ?? 0}`,
    `- **Version Releases**: ${publishPlan.releases.length}`,
    `- **Mirrors**: ${(builtIndex.mirrors ?? []).map((m) => `\`${m}\``).join(", ") || "(none)"}`,
    "",
  ];

  const reserved = mods.filter((m) => m.isReservedNamespace).map((m) => m.mod.id);
  if (reserved.length > 0) {
    lines.push(
      `> [!IMPORTANT]`,
      `> Reserved brand namespace mods included: ${reserved.map((id) => `\`${id}\``).join(", ")}`,
      "",
    );
  }

  if (publishPlan.releases.length > 0) {
    lines.push(
      "| Mod | Version | Release Tag | Assets |",
      "| --- | --- | --- | --- |",
    );
    for (const rel of publishPlan.releases) {
      lines.push(`| \`${rel.modId}\` | \`${rel.version}\` | \`${rel.tag}\` | ${rel.assets.length} |`);
    }
    lines.push("");
  }

  fs.mkdirSync(path.dirname(summaryPath), { recursive: true });
  fs.appendFileSync(summaryPath, `${lines.join("\n")}\n`, "utf8");
}

export async function runBuildRegistry(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  const allowLocalhostHttp = process.env.EVERYWHERE_REGISTRY_ALLOW_LOCALHOST_HTTP === "1";

  const registryPath = path.join(options.repoRoot, "registry.json");
  const registry = readJsonFile(registryPath, "registry.json");
  validateRegistryConfig(registry, allowLocalhostHttp);

  const mods = loadAndValidateMods(options.repoRoot, registry, allowLocalhostHttp);
  const sdkDllPath = await resolveSdkDllPath({
    repoRoot: options.repoRoot,
    sdkVersion: registry.sdkVersion,
  });

  const resolvedArchives = [];
  const specPackages = [];

  for (const { mod } of mods) {
    for (const versionSpec of mod.versions) {
      const resolved = await resolvePackageArchive({
        modId: mod.id,
        versionSpec,
        registry,
        cacheDir: options.cacheDir,
        allowLocalhostHttp,
      });

      resolvedArchives.push({
        modId: mod.id,
        version: versionSpec.version,
        ...resolved,
      });

      const pkgEntry = {
        path: resolved.path,
        ...(versionSpec.publishedAt !== undefined ? { publishedAt: versionSpec.publishedAt } : {}),
        releaseTag: versionSpec.releaseTag,
        ...(mod.category !== undefined ? { category: mod.category } : {}),
        labels: mod.labels ?? [],
        keywords: mod.keywords ?? [],
        sortValues: mod.sortValues ?? {},
        isDefaultEnabled: Boolean(mod.isDefaultEnabled),
        channels: versionSpec.channels ?? [],
      };
      specPackages.push(pkgEntry);
    }
  }

  const siteDir = path.join(options.outputDir, "site");
  fs.rmSync(options.outputDir, { recursive: true, force: true });
  fs.mkdirSync(siteDir, { recursive: true });

  const indexSpec = {
    format: 1,
    id: registry.id,
    title: registry.title,
    description: registry.description,
    mirrors: registry.mirrors ?? [],
    metadata: {
      categories: registry.metadata.categories,
      labels: registry.metadata.labels,
      sortKeys: registry.metadata.sortKeys,
    },
    layout: "release",
    packages: specPackages,
  };

  const specPath = path.join(options.outputDir, "index-spec.json");
  const indexOutputPath = path.join(siteDir, "index.json");
  fs.writeFileSync(specPath, `${JSON.stringify(indexSpec, null, 2)}\n`, "utf8");

  const cliArgs = [sdkDllPath, "build-index", specPath, indexOutputPath];
  if (options.privateKeyPath) {
    if (!fs.existsSync(options.privateKeyPath)) {
      throw new Error(`Signing private key file does not exist: ${options.privateKeyPath}`);
    }
    cliArgs.push(options.privateKeyPath);
  }

  execFileSync("dotnet", cliArgs, { stdio: "inherit" });

  const builtIndex = readJsonFile(indexOutputPath, "generated index.json");
  if (options.privateKeyPath && (!builtIndex.publicKey || !builtIndex.signature)) {
    throw new Error("Signed build did not emit publicKey/signature in index.json.");
  }

  const publishPlan = collectPublishPlan({
    registry,
    builtIndex,
    siteDir,
    resolvedArchives,
  });

  const planPath = path.join(options.outputDir, "publish-plan.json");
  fs.writeFileSync(planPath, `${JSON.stringify(publishPlan, null, 2)}\n`, "utf8");

  writeSummary({
    summaryPath: options.summaryPath,
    builtIndex,
    mods,
    publishPlan,
    signed: Boolean(options.privateKeyPath),
  });

  console.log(`Built ${publishPlan.releases.length} version release(s) -> ${indexOutputPath}`);
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  runBuildRegistry().catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  });
}
