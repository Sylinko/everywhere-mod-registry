import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const SDK_VERSION_PATTERN = /^[0-9]+(?:\.[0-9]+){2,3}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const INT32_MAX = 2_147_483_647;

/**
 * Validates a pinned `Everywhere.Modding.Sdk` NuGet package version before it
 * participates in cache path construction or network URL formatting.
 */
export function validateSdkVersion(sdkVersion, contextLabel = "sdkVersion") {
  if (typeof sdkVersion !== "string" || sdkVersion.length === 0) {
    throw new Error(`${contextLabel} must be a non-empty string.`);
  }
  if (/[\s/\\]/.test(sdkVersion) || sdkVersion.includes("..")) {
    throw new Error(`${contextLabel} '${sdkVersion}' contains disallowed path or whitespace characters.`);
  }
  if (!SDK_VERSION_PATTERN.test(sdkVersion)) {
    throw new Error(`${contextLabel} '${sdkVersion}' is not a valid NuGet package version.`);
  }

  const dashIndex = sdkVersion.indexOf("-");
  const numericPart = dashIndex === -1 ? sdkVersion : sdkVersion.slice(0, dashIndex);
  for (const segment of numericPart.split(".")) {
    const parsed = Number(segment);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > INT32_MAX) {
      throw new Error(`${contextLabel} '${sdkVersion}' has out-of-range numeric component '${segment}'.`);
    }
  }

  return sdkVersion.toLowerCase();
}

function resolvePathInside(baseDir, ...segments) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, ...segments);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Resolved SDK cache path '${resolvedTarget}' escapes allowed root '${resolvedBase}'.`);
  }
  return resolvedTarget;
}

/**
 * Resolves a usable `Everywhere.Modding.Sdk.dll` path, preferring an explicit
 * local path override (`EVERYWHERE_MODDING_SDK_DLL`) before downloading and
 * extracting the pinned NuGet package version declared in `registry.json`.
 */
export async function resolveSdkDllPath({
  repoRoot,
  sdkVersion,
  cacheRoot = path.join(repoRoot, ".cache", "sdk"),
  logger = console,
  fetchImpl = fetch,
}) {
  const overridePath = process.env.EVERYWHERE_MODDING_SDK_DLL?.trim();
  if (overridePath) {
    const resolvedOverride = path.resolve(overridePath);
    if (!fs.existsSync(resolvedOverride)) {
      throw new Error(`EVERYWHERE_MODDING_SDK_DLL points to a missing file: ${resolvedOverride}`);
    }
    return resolvedOverride;
  }

  const normalizedVersion = validateSdkVersion(sdkVersion, "registry.json sdkVersion");
  const resolvedCacheRoot = path.resolve(cacheRoot);
  const extractDir = resolvePathInside(resolvedCacheRoot, normalizedVersion);
  const sdkDllPath = resolvePathInside(extractDir, "tools", "net11.0", "Everywhere.Modding.Sdk.dll");
  if (fs.existsSync(sdkDllPath)) {
    return sdkDllPath;
  }

  const nupkgUrl = `https://api.nuget.org/v3-flatcontainer/everywhere.modding.sdk/${encodeURIComponent(normalizedVersion)}/everywhere.modding.sdk.${encodeURIComponent(normalizedVersion)}.nupkg`;
  logger.log(`Downloading Everywhere.Modding.Sdk ${sdkVersion} from ${nupkgUrl}...`);

  const tempNupkg = resolvePathInside(resolvedCacheRoot, `everywhere.modding.sdk.${normalizedVersion}.nupkg.tmp`);
  const tempExtractDir = resolvePathInside(resolvedCacheRoot, `${normalizedVersion}.tmp.${process.pid}.${Date.now()}`);
  const extractedDll = resolvePathInside(tempExtractDir, "tools", "net11.0", "Everywhere.Modding.Sdk.dll");

  fs.mkdirSync(resolvedCacheRoot, { recursive: true });

  try {
    const response = await fetchImpl(nupkgUrl, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) {
      throw new Error(`Failed to download NuGet package (${response.status} ${response.statusText}): ${nupkgUrl}`);
    }

    const bytes = Buffer.from(await response.arrayBuffer());
    fs.writeFileSync(tempNupkg, bytes);
    fs.mkdirSync(tempExtractDir, { recursive: true });

    extractZipArchive(tempNupkg, tempExtractDir);

    if (!fs.existsSync(extractedDll)) {
      throw new Error(`Extracted NuGet package is missing tools/net11.0/Everywhere.Modding.Sdk.dll.`);
    }

    fs.rmSync(extractDir, { recursive: true, force: true });
    fs.renameSync(tempExtractDir, extractDir);
    return sdkDllPath;
  } finally {
    fs.rmSync(tempNupkg, { force: true });
    fs.rmSync(tempExtractDir, { recursive: true, force: true });
  }
}

function extractZipArchive(zipPath, destinationDir) {
  if (process.platform === "win32") {
    execFileSync(
      "pwsh",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory($env:EXTRACT_ZIP_PATH, $env:EXTRACT_DEST_DIR, $true)",
      ],
      {
        stdio: "inherit",
        env: {
          ...process.env,
          EXTRACT_ZIP_PATH: zipPath,
          EXTRACT_DEST_DIR: destinationDir,
        },
      },
    );
    return;
  }

  execFileSync("unzip", ["-oq", zipPath, "-d", destinationDir], { stdio: "inherit" });
}
