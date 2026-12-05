import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildCnbAssetDownloadUrl,
  DEFAULT_CNB_API_BASE_URL,
  DEFAULT_CNB_WEB_BASE_URL,
  downloadAnonymousAssetBytes,
  ensureCnbRelease,
  pushTagToCnb,
  uploadAssetToCnbRelease,
  verifyAnonymousAssetSha256,
} from "./cnb-sync.mjs";

const DEFAULT_GITHUB_API_BASE = "https://api.github.com";
const DEFAULT_GITHUB_WEB_BASE = "https://github.com";

function parseArgs(argv) {
  const options = {
    planPath: "dist/publish-plan.json",
    skipCnb: process.env.SKIP_CNB === "true",
  };

  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case "--plan":
        options.planPath = argv[++i];
        break;
      case "--skip-cnb":
        options.skipCnb = true;
        break;
      default:
        throw new Error(`Unknown argument '${argv[i]}'.`);
    }
  }

  options.planPath = path.resolve(options.planPath);
  return options;
}

function githubHeaders(token, extra = {}) {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    ...extra,
  };
}

function buildGitHubAssetDownloadUrl(githubWebBase, repo, tagName, assetName) {
  const base = githubWebBase.replace(/\/+$/, "");
  return `${base}/${repo}/releases/download/${encodeURIComponent(tagName)}/${encodeURIComponent(assetName)}`;
}

async function fetchGitHubReleaseByTag({ githubApiBase, repo, tagName, githubToken, fetchImpl }) {
  const lookupUrl = `${githubApiBase}/repos/${repo}/releases/tags/${encodeURIComponent(tagName)}`;
  const lookup = await fetchImpl(lookupUrl, {
    headers: githubHeaders(githubToken),
    signal: AbortSignal.timeout(30_000),
  });

  if (lookup.status === 404) {
    await lookup.body?.cancel?.().catch(() => {});
    return null;
  }
  if (!lookup.ok) {
    const text = await lookup.text();
    throw new Error(`GitHub release lookup failed (${lookup.status}): ${text}`);
  }

  return lookup.json();
}

async function ensureGitHubRelease({ githubApiBase, repo, tagName, name, body, prerelease, githubToken, fetchImpl }) {
  const existing = await fetchGitHubReleaseByTag({ githubApiBase, repo, tagName, githubToken, fetchImpl });
  if (existing) {
    return existing;
  }

  const createUrl = `${githubApiBase}/repos/${repo}/releases`;
  const created = await fetchImpl(createUrl, {
    method: "POST",
    headers: githubHeaders(githubToken, { "Content-Type": "application/json" }),
    body: JSON.stringify({
      tag_name: tagName,
      name: name || tagName,
      body: body || "",
      draft: false,
      prerelease: Boolean(prerelease),
      make_latest: "false",
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!created.ok) {
    const text = await created.text();
    throw new Error(`GitHub release create failed (${created.status}): ${text}`);
  }

  return created.json();
}

async function deleteGitHubAsset({ githubApiBase, repo, assetId, assetName, githubToken, fetchImpl }) {
  const del = await fetchImpl(`${githubApiBase}/repos/${repo}/releases/assets/${assetId}`, {
    method: "DELETE",
    headers: githubHeaders(githubToken),
    signal: AbortSignal.timeout(30_000),
  });
  if (!del.ok && del.status !== 404) {
    const text = await del.text();
    throw new Error(`Failed deleting existing GitHub asset '${assetName}' (${del.status}): ${text}`);
  }
  await del.body?.cancel?.().catch(() => {});
}

async function postGitHubAssetBytes({ release, assetName, contentType, bytes, githubToken, fetchImpl }) {
  const uploadBase = String(release.upload_url).replace(/\{.*\}$/, "");
  const uploadUrl = `${uploadBase}?name=${encodeURIComponent(assetName)}`;
  const response = await fetchImpl(uploadUrl, {
    method: "POST",
    headers: githubHeaders(githubToken, {
      "Content-Type": contentType || "application/octet-stream",
      "Content-Length": String(bytes.byteLength),
    }),
    body: bytes,
    signal: AbortSignal.timeout(5 * 60_000),
  });

  if (!response.ok) {
    const text = await response.text();
    const error = new Error(`GitHub asset upload failed for '${assetName}' (${response.status}): ${text}`);
    error.httpStatus = response.status;
    throw error;
  }

  return response.json();
}

function isStarterGitHubAsset(asset) {
  return typeof asset?.state === "string" && asset.state.trim().toLowerCase() === "starter";
}

function verifyGitHubAssetMetadata(assetObj, { assetName, expectedSize, expectedSha256, expectedUrl }) {
  if (!assetObj || typeof assetObj !== "object") {
    return { ok: false, reason: `GitHub API returned an empty asset payload for '${assetName}'.` };
  }

  if (typeof assetObj.state === "string" && assetObj.state.trim().toLowerCase() !== "uploaded") {
    return { ok: false, reason: `GitHub asset '${assetName}' is in unexpected state '${assetObj.state}'.` };
  }

  if (Number(assetObj.size) !== expectedSize) {
    return {
      ok: false,
      reason: `GitHub asset '${assetName}' has conflicting size (${assetObj.size} != ${expectedSize}).`,
    };
  }

  if (typeof assetObj.digest === "string" && assetObj.digest.trim().length > 0) {
    const normalizedDigest = assetObj.digest.trim().toLowerCase();
    if (normalizedDigest !== `sha256:${expectedSha256}`) {
      return {
        ok: false,
        reason: `GitHub asset '${assetName}' has conflicting digest (${normalizedDigest} != sha256:${expectedSha256}).`,
      };
    }
  }

  if (
    expectedUrl
    && typeof assetObj.browser_download_url === "string"
    && assetObj.browser_download_url.trim().length > 0
    && assetObj.browser_download_url !== expectedUrl
  ) {
    return {
      ok: false,
      reason: `GitHub asset '${assetName}' URL mismatch (${assetObj.browser_download_url} != ${expectedUrl}).`,
    };
  }

  return { ok: true };
}

async function deleteStarterGitHubAssets({ githubApiBase, repo, starters, tagName, githubToken, fetchImpl }) {
  for (const starter of starters) {
    console.log(`  [GitHub] Removing incomplete starter asset '${starter.name}' (id=${starter.id}) from release '${tagName}'...`);
    await deleteGitHubAsset({
      githubApiBase,
      repo,
      assetId: starter.id,
      assetName: starter.name,
      githubToken,
      fetchImpl,
    });
  }
}

async function uploadGitHubRollingAssetWithRetry({
  githubApiBase,
  repo,
  release,
  tagName,
  assetName,
  contentType,
  bytes,
  expectedSha256,
  publicUrl,
  githubToken,
  fetchImpl,
  allowLocalhostHttp,
  retryDelayMs,
}) {
  let activeRelease = release;
  let lastUploadError = null;

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const uploaded = await postGitHubAssetBytes({
        release: activeRelease,
        assetName,
        contentType,
        bytes,
        githubToken,
        fetchImpl,
      });
      const check = verifyGitHubAssetMetadata(uploaded, {
        assetName,
        expectedSize: bytes.byteLength,
        expectedSha256,
        expectedUrl: publicUrl,
      });
      if (!check.ok) {
        throw new Error(check.reason);
      }
      return { alreadyVerified: true };
    } catch (err) {
      lastUploadError = err;
      const latest = await fetchGitHubReleaseByTag({
        githubApiBase,
        repo,
        tagName,
        githubToken,
        fetchImpl,
      }).catch(() => null);

      if (latest) {
        activeRelease = latest;
        const residuals = (latest.assets ?? []).filter((item) => item.name === assetName);
        const completed = residuals.find((item) => !isStarterGitHubAsset(item));
        if (completed) {
          const hasDigest = typeof completed.digest === "string" && completed.digest.trim().length > 0;
          const check = hasDigest
            ? verifyGitHubAssetMetadata(completed, {
                assetName,
                expectedSize: bytes.byteLength,
                expectedSha256,
                expectedUrl: publicUrl,
              })
            : await verifyAnonymousAssetSha256(publicUrl, {
                expectedSha256,
                expectedSize: bytes.byteLength,
                fetchImpl,
                allowLocalhostHttp,
              });
          if (check.ok) {
            return { alreadyVerified: true };
          }
          await deleteGitHubAsset({
            githubApiBase,
            repo,
            assetId: completed.id,
            assetName,
            githubToken,
            fetchImpl,
          });
        }

        const starters = residuals.filter((item) => isStarterGitHubAsset(item));
        if (starters.length > 0) {
          await deleteStarterGitHubAssets({
            githubApiBase,
            repo,
            starters,
            tagName,
            githubToken,
            fetchImpl,
          });
        }
      }

      if (attempt < 3 && retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
  }

  throw lastUploadError;
}

async function syncImmutableGitHubAsset({
  githubApiBase,
  githubWebBase,
  repo,
  release,
  tagName,
  asset,
  githubToken,
  fetchImpl,
  allowLocalhostHttp,
}) {
  const publicUrl = buildGitHubAssetDownloadUrl(githubWebBase, repo, tagName, asset.name);
  const matching = (release.assets ?? []).filter((item) => item.name === asset.name);
  const completed = matching.find((item) => !isStarterGitHubAsset(item));
  const starters = matching.filter((item) => isStarterGitHubAsset(item));

  if (completed) {
    const hasDigest = typeof completed.digest === "string" && completed.digest.trim().length > 0;
    const metaCheck = verifyGitHubAssetMetadata(completed, {
      assetName: asset.name,
      expectedSize: asset.size,
      expectedSha256: asset.sha256,
      expectedUrl: publicUrl,
    });
    if (!metaCheck.ok) {
      throw new Error(
        `Existing immutable GitHub asset '${asset.name}' in release '${tagName}' failed metadata verification (${metaCheck.reason}); refusing to skip or overwrite.`,
      );
    }

    if (!hasDigest) {
      // Fall back to anonymous download verification when GitHub did not supply a SHA-256 digest.
      const verified = await verifyAnonymousAssetSha256(publicUrl, {
        expectedSha256: asset.sha256,
        expectedSize: asset.size,
        fetchImpl,
        allowLocalhostHttp,
      });
      if (!verified.ok) {
        throw new Error(
          `Existing immutable GitHub asset '${asset.name}' in release '${tagName}' failed content verification (${verified.reason}); refusing to skip or overwrite.`,
        );
      }
    }

    return { status: "skipped-existing", url: publicUrl };
  }

  if (starters.length > 0) {
    await deleteStarterGitHubAssets({
      githubApiBase,
      repo,
      starters,
      tagName,
      githubToken,
      fetchImpl,
    });
  }

  const bytes = fs.readFileSync(asset.path);
  const uploaded = await postGitHubAssetBytes({
    release,
    assetName: asset.name,
    contentType: asset.contentType,
    bytes,
    githubToken,
    fetchImpl,
  });

  const metaCheck = verifyGitHubAssetMetadata(uploaded, {
    assetName: asset.name,
    expectedSize: asset.size,
    expectedSha256: asset.sha256,
    expectedUrl: publicUrl,
  });
  if (!metaCheck.ok) {
    throw new Error(`Uploaded GitHub asset '${asset.name}' failed metadata verification: ${metaCheck.reason}`);
  }

  return { status: "uploaded", url: publicUrl };
}

async function replaceGitHubRollingIndex({
  githubApiBase,
  githubWebBase,
  repo,
  indexTag,
  indexAsset,
  candidateBytes,
  githubToken,
  fetchImpl,
  allowLocalhostHttp,
  retryDelayMs,
}) {
  if (!Buffer.isBuffer(candidateBytes)) {
    throw new Error("replaceGitHubRollingIndex requires pre-validated candidateBytes Buffer.");
  }

  const ghIndexRelease = await ensureGitHubRelease({
    githubApiBase,
    repo,
    tagName: indexTag,
    name: "Mod Registry Index",
    body: "Rolling signed v1 mod repository index (`index.json`). Do not edit manually.",
    prerelease: false,
    githubToken,
    fetchImpl,
  });

  const ghIndexUrl = buildGitHubAssetDownloadUrl(githubWebBase, repo, indexTag, indexAsset.name);
  const matching = (ghIndexRelease.assets ?? []).filter((item) => item.name === indexAsset.name);
  const completedExisting = matching.find((item) => !isStarterGitHubAsset(item));
  const starterAssets = matching.filter((item) => isStarterGitHubAsset(item));

  // Back up completed live index bytes before any remote mutation so delete/upload/verify
  // failures (including ambiguous DELETE transport errors) can safely restore it.
  let previousIndexBytes = null;
  let previousIndexSha = null;
  if (completedExisting) {
    const backupUrl = completedExisting.browser_download_url || ghIndexUrl;
    const backup = await downloadAnonymousAssetBytes(backupUrl, {
      expectedSize: Number(completedExisting.size) > 0 ? Number(completedExisting.size) : undefined,
      fetchImpl,
      allowLocalhostHttp,
    });
    if (!backup.ok) {
      throw new Error(`Failed backing up current live GitHub index.json before cutover: ${backup.reason}`);
    }
    previousIndexBytes = backup.bytes;
    previousIndexSha = backup.sha256;
    console.log(
      `Backed up live GitHub index.json (${previousIndexBytes.byteLength} bytes, sha256:${previousIndexSha.slice(0, 12)}...).`,
    );

    if (
      previousIndexSha === indexAsset.sha256
      && previousIndexBytes.byteLength === indexAsset.size
      && starterAssets.length === 0
    ) {
      return ghIndexUrl;
    }
  }

  try {
    if (completedExisting) {
      await deleteGitHubAsset({
        githubApiBase,
        repo,
        assetId: completedExisting.id,
        assetName: indexAsset.name,
        githubToken,
        fetchImpl,
      });
    }
    if (starterAssets.length > 0) {
      await deleteStarterGitHubAssets({
        githubApiBase,
        repo,
        starters: starterAssets,
        tagName: indexTag,
        githubToken,
        fetchImpl,
      });
    }

    await uploadGitHubRollingAssetWithRetry({
      githubApiBase,
      repo,
      release: ghIndexRelease,
      tagName: indexTag,
      assetName: indexAsset.name,
      contentType: indexAsset.contentType,
      bytes: candidateBytes,
      expectedSha256: indexAsset.sha256,
      publicUrl: ghIndexUrl,
      githubToken,
      fetchImpl,
      allowLocalhostHttp,
      retryDelayMs,
    });
  } catch (cutoverError) {
    if (previousIndexBytes) {
      console.error(`GitHub index cutover failed (${cutoverError.message}); inspecting remote state for rollback...`);
      try {
        const latestRelease = await fetchGitHubReleaseByTag({
          githubApiBase,
          repo,
          tagName: indexTag,
          githubToken,
          fetchImpl,
        });
        const residuals = (latestRelease?.assets ?? []).filter((item) => item.name === indexAsset.name);
        const residualStarters = residuals.filter((item) => isStarterGitHubAsset(item));
        if (residualStarters.length > 0) {
          await deleteStarterGitHubAssets({
            githubApiBase,
            repo,
            starters: residualStarters,
            tagName: indexTag,
            githubToken,
            fetchImpl,
          });
        }

        const completedResidual = residuals.find((item) => !isStarterGitHubAsset(item));
        let needsRestore = true;
        if (completedResidual) {
          const intactCheck = await verifyAnonymousAssetSha256(ghIndexUrl, {
            expectedSha256: previousIndexSha,
            expectedSize: previousIndexBytes.byteLength,
            fetchImpl,
            allowLocalhostHttp,
          });
          if (intactCheck.ok) {
            needsRestore = false;
            console.error(`Previous GitHub index.json is still intact remotely (sha256:${previousIndexSha}); skipping re-upload.`);
          } else {
            await deleteGitHubAsset({
              githubApiBase,
              repo,
              assetId: completedResidual.id,
              assetName: indexAsset.name,
              githubToken,
              fetchImpl,
            });
          }
        }

        if (needsRestore) {
          await uploadGitHubRollingAssetWithRetry({
            githubApiBase,
            repo,
            release: latestRelease || ghIndexRelease,
            tagName: indexTag,
            assetName: indexAsset.name,
            contentType: indexAsset.contentType,
            bytes: previousIndexBytes,
            expectedSha256: previousIndexSha,
            publicUrl: ghIndexUrl,
            githubToken,
            fetchImpl,
            allowLocalhostHttp,
            retryDelayMs,
          });
          console.error(`Rollback succeeded: restored previous GitHub index.json (sha256:${previousIndexSha}).`);
        }
      } catch (rollbackError) {
        console.error(`CRITICAL: Failed restoring previous GitHub index.json: ${rollbackError.message}`);
      }
    } else {
      try {
        const latestRelease = await fetchGitHubReleaseByTag({
          githubApiBase,
          repo,
          tagName: indexTag,
          githubToken,
          fetchImpl,
        });
        const residualStarters = (latestRelease?.assets ?? []).filter(
          (item) => item.name === indexAsset.name && isStarterGitHubAsset(item),
        );
        if (residualStarters.length > 0) {
          await deleteStarterGitHubAssets({
            githubApiBase,
            repo,
            starters: residualStarters,
            tagName: indexTag,
            githubToken,
            fetchImpl,
          });
        }
      } catch {
        // Best-effort cleanup on failed initial publish.
      }
    }
    throw cutoverError;
  }

  return ghIndexUrl;
}

export async function runPublishRegistry(argv = process.argv.slice(2), deps = {}) {
  const options = parseArgs(argv);
  if (!fs.existsSync(options.planPath)) {
    throw new Error(`Publish plan not found: ${options.planPath}`);
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const githubApiBase = (deps.githubApiBase ?? DEFAULT_GITHUB_API_BASE).replace(/\/+$/, "");
  const githubWebBase = (deps.githubWebBase ?? DEFAULT_GITHUB_WEB_BASE).replace(/\/+$/, "");
  const cnbApiBase = (deps.cnbApiBase ?? DEFAULT_CNB_API_BASE_URL).replace(/\/+$/, "");
  const cnbWebBase = (deps.cnbWebBase ?? DEFAULT_CNB_WEB_BASE_URL).replace(/\/+$/, "");
  const pushTagFn = deps.pushTagFn ?? pushTagToCnb;
  const allowLocalhostHttp = deps.allowLocalhostHttp ?? (process.env.EVERYWHERE_REGISTRY_ALLOW_LOCALHOST_HTTP === "1");
  const retryDelayMs = deps.retryDelayMs ?? 1000;

  const plan = JSON.parse(fs.readFileSync(options.planPath, "utf8"));
  const githubToken = process.env.GITHUB_TOKEN?.trim();
  if (!githubToken) {
    throw new Error("GITHUB_TOKEN is required.");
  }

  const cnbToken = process.env.CNB_TOKEN?.trim();
  if (!options.skipCnb && !cnbToken) {
    throw new Error("CNB_TOKEN is required unless --skip-cnb is set.");
  }

  // Validate candidate index locally before mutating any remote releases.
  if (!plan.index?.path || !fs.existsSync(plan.index.path)) {
    throw new Error(`Candidate index.json not found: ${plan.index?.path}`);
  }
  const indexBytes = fs.readFileSync(plan.index.path);
  const localIndexSha = crypto.createHash("sha256").update(indexBytes).digest("hex");
  if (localIndexSha !== plan.index.sha256 || indexBytes.byteLength !== plan.index.size) {
    throw new Error("Candidate index.json digest or size does not match publish-plan.json.");
  }
  JSON.parse(indexBytes.toString("utf8"));

  // Phase 1: Ensure every immutable version release asset (ZIP + docs) exists AND passes
  // full anonymous SHA-256 verification on BOTH GitHub and CNB BEFORE updating index.json.
  for (const rel of plan.releases ?? []) {
    console.log(`Syncing immutable version release '${rel.tag}'...`);
    const ghRelease = await ensureGitHubRelease({
      githubApiBase,
      repo: plan.githubRepo,
      tagName: rel.tag,
      name: `${rel.modId} ${rel.version}`,
      body: `Immutable mod release for \`${rel.modId}\` v\`${rel.version}\`.`,
      prerelease: rel.version.includes("-"),
      githubToken,
      fetchImpl,
    });

    for (const asset of rel.assets) {
      const ghRes = await syncImmutableGitHubAsset({
        githubApiBase,
        githubWebBase,
        repo: plan.githubRepo,
        release: ghRelease,
        tagName: rel.tag,
        asset,
        githubToken,
        fetchImpl,
        allowLocalhostHttp,
      });
      console.log(`  [GitHub] ${asset.name}: ${ghRes.status}`);
    }

    if (!options.skipCnb) {
      pushTagFn({ tagName: rel.tag, cnbRepo: plan.cnbRepo, cnbToken });
      const cnbRelease = await ensureCnbRelease({
        tagName: rel.tag,
        name: `${rel.modId} ${rel.version}`,
        body: `Immutable mod release for \`${rel.modId}\` v\`${rel.version}\`.`,
        prerelease: rel.version.includes("-"),
        cnbRepo: plan.cnbRepo,
        cnbToken,
        apiBaseUrl: cnbApiBase,
        fetchImpl,
      });

      for (const asset of rel.assets) {
        const cnbRes = await uploadAssetToCnbRelease({
          cnbReleaseId: cnbRelease.id,
          tagName: rel.tag,
          assetName: asset.name,
          filePath: asset.path,
          size: asset.size,
          sha256: asset.sha256,
          contentType: asset.contentType,
          overwrite: false,
          cnbRepo: plan.cnbRepo,
          cnbToken,
          apiBaseUrl: cnbApiBase,
          webBaseUrl: cnbWebBase,
          existingAssets: cnbRelease.assets ?? [],
          fetchImpl,
          allowLocalhostHttp,
          retryDelayMs,
        });
        console.log(`  [CNB]    ${asset.name}: ${cnbRes.status}`);
      }
    }
  }

  // Phase 2: Sequential cutover of rolling `index` release (`index.json`).
  // All new version assets are already verified live on both mirrors.
  // Update CNB first (in-place overwrite without pre-delete), then update GitHub with
  // automatic backup/restore of the previous GitHub index.json on failure.
  const indexTag = plan.indexReleaseTag || "index";
  console.log(`Updating rolling index release '${indexTag}'...`);

  if (!options.skipCnb) {
    pushTagFn({ tagName: indexTag, cnbRepo: plan.cnbRepo, cnbToken });
    const cnbIndexRelease = await ensureCnbRelease({
      tagName: indexTag,
      name: "Mod Registry Index",
      body: "Rolling signed v1 mod repository index (`index.json`). Do not edit manually.",
      prerelease: false,
      cnbRepo: plan.cnbRepo,
      cnbToken,
      apiBaseUrl: cnbApiBase,
      fetchImpl,
    });

    await uploadAssetToCnbRelease({
      cnbReleaseId: cnbIndexRelease.id,
      tagName: indexTag,
      assetName: plan.index.name,
      filePath: plan.index.path,
      size: plan.index.size,
      sha256: plan.index.sha256,
      contentType: plan.index.contentType,
      overwrite: true,
      cnbRepo: plan.cnbRepo,
      cnbToken,
      apiBaseUrl: cnbApiBase,
      webBaseUrl: cnbWebBase,
      existingAssets: cnbIndexRelease.assets ?? [],
      fetchImpl,
      allowLocalhostHttp,
      retryDelayMs,
    });

    const cnbIndexUrl = buildCnbAssetDownloadUrl(indexTag, plan.index.name, {
      webBaseUrl: cnbWebBase,
      cnbRepo: plan.cnbRepo,
    });
    console.log(`Verified CNB index: ${cnbIndexUrl}`);
  }

  const ghIndexUrl = await replaceGitHubRollingIndex({
    githubApiBase,
    githubWebBase,
    repo: plan.githubRepo,
    indexTag,
    indexAsset: plan.index,
    candidateBytes: indexBytes,
    githubToken,
    fetchImpl,
    allowLocalhostHttp,
    retryDelayMs,
  });
  console.log(`Verified GitHub index: ${ghIndexUrl}`);
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  runPublishRegistry().catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  });
}
