import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_CNB_REPO = "sylinko/everywhere-mod-registry";
export const DEFAULT_CNB_API_BASE_URL = "https://api.cnb.cool";
export const DEFAULT_CNB_WEB_BASE_URL = "https://cnb.cool";
const REQUEST_TIMEOUT_MS = 60_000;
const VERIFY_TIMEOUT_MS = 60_000;
const TRANSFER_TIMEOUT_MS = 5 * 60_000;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

export function buildCnbAssetDownloadUrl(tagName, assetName, { webBaseUrl = DEFAULT_CNB_WEB_BASE_URL, cnbRepo = DEFAULT_CNB_REPO } = {}) {
  const normalizedBase = webBaseUrl.replace(/\/+$/, "");
  const normalizedRepo = cnbRepo.replace(/^\/+|\/+$/g, "");
  return `${normalizedBase}/${normalizedRepo}/-/releases/download/${encodeURIComponent(tagName)}/${encodeURIComponent(assetName)}`;
}

function buildCnbApiHeaders(token, extra = {}) {
  return {
    Accept: "application/vnd.cnb.api+json",
    Authorization: `Bearer ${token}`,
    ...extra,
  };
}

function assertSafeDownloadUrl(rawUrl, contextLabel, allowLocalhostHttp = false) {
  const parsed = new URL(rawUrl);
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
  throw new Error(`${contextLabel} must use HTTPS (got ${parsed.protocol}): ${rawUrl}`);
}

function withCnbGitAskpass(cnbToken, fn) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cnb-askpass-"));
  const askpassPath = path.join(tempDir, "askpass.sh");
  fs.writeFileSync(
    askpassPath,
    [
      "#!/usr/bin/env sh",
      "case \"$1\" in",
      "  *Username*) printf '%s\\n' \"cnb\" ;;",
      "  *Password*) printf '%s\\n' \"$CNB_TOKEN\" ;;",
      "  *) printf '%s\\n' \"\" ;;",
      "esac",
      "",
    ].join("\n"),
    { mode: 0o700 },
  );

  try {
    return fn({
      ...process.env,
      CNB_TOKEN: cnbToken,
      GIT_ASKPASS: askpassPath,
      GIT_TERMINAL_PROMPT: "0",
    });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

export function pushTagToCnb({ tagName, commitRef = "HEAD", cnbRepo = DEFAULT_CNB_REPO, cnbToken }) {
  const remoteUrl = `https://cnb.cool/${cnbRepo.replace(/^\/+|\/+$/g, "")}.git`;
  withCnbGitAskpass(cnbToken, (env) => {
    // Seed main branch on CNB if the mirror repository still has no main branch.
    try {
      execFileSync("git", ["ls-remote", "--exit-code", "--heads", remoteUrl, "main"], { env, stdio: "ignore" });
    } catch {
      execFileSync("git", ["push", "--no-verify", remoteUrl, `${commitRef}:refs/heads/main`], { env, stdio: "inherit" });
    }

    const existingTag = execFileSync("git", ["ls-remote", "--tags", remoteUrl, `refs/tags/${tagName}`], {
      env,
      encoding: "utf8",
    }).trim();

    if (!existingTag) {
      execFileSync("git", ["push", "--no-verify", remoteUrl, `${commitRef}:refs/tags/${tagName}`], {
        env,
        stdio: "inherit",
      });
    }
  });
}

export async function fetchCnbReleaseByTag({
  apiBaseUrl = DEFAULT_CNB_API_BASE_URL,
  cnbRepo = DEFAULT_CNB_REPO,
  tagName,
  cnbToken,
  fetchImpl = fetch,
}) {
  const normalizedApiBase = apiBaseUrl.replace(/\/+$/, "");
  const normalizedRepo = cnbRepo.replace(/^\/+|\/+$/g, "");
  const url = `${normalizedApiBase}/${normalizedRepo}/-/releases/tags/${encodeURIComponent(tagName)}`;
  const response = await fetchImpl(url, {
    method: "GET",
    headers: buildCnbApiHeaders(cnbToken),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (response.status === 404) {
    await response.body?.cancel?.().catch(() => {});
    return null;
  }

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`CNB release lookup failed (${response.status}): ${text}`);
  }

  return response.json();
}

export async function ensureCnbRelease({
  tagName,
  name,
  body = "",
  prerelease = false,
  cnbRepo = DEFAULT_CNB_REPO,
  cnbToken,
  apiBaseUrl = DEFAULT_CNB_API_BASE_URL,
  fetchImpl = fetch,
}) {
  const existing = await fetchCnbReleaseByTag({ apiBaseUrl, cnbRepo, tagName, cnbToken, fetchImpl });
  if (existing?.id) {
    return existing;
  }

  const normalizedApiBase = apiBaseUrl.replace(/\/+$/, "");
  const normalizedRepo = cnbRepo.replace(/^\/+|\/+$/g, "");
  const url = `${normalizedApiBase}/${normalizedRepo}/-/releases`;

  const response = await fetchImpl(url, {
    method: "POST",
    headers: buildCnbApiHeaders(cnbToken, { "Content-Type": "application/json" }),
    body: JSON.stringify({
      tag_name: tagName,
      name: name || tagName,
      body,
      draft: false,
      prerelease: Boolean(prerelease),
      make_latest: "false",
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`CNB release create failed (${response.status}): ${text}`);
  }

  return response.json();
}

export async function downloadAnonymousAssetBytes(
  url,
  { expectedSize, maxRedirects = 5, fetchImpl = fetch, allowLocalhostHttp = false } = {},
) {
  let currentUrl;
  try {
    currentUrl = assertSafeDownloadUrl(url, "Asset download URL", allowLocalhostHttp);
  } catch (error) {
    return { ok: false, reason: error.message };
  }

  for (let hop = 0; hop <= maxRedirects; hop++) {
    let response;
    try {
      response = await fetchImpl(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
      });
    } catch (error) {
      return { ok: false, reason: `Request failed: ${error.message}` };
    }

    if (REDIRECT_STATUS_CODES.has(response.status)) {
      const location = response.headers?.get?.("location");
      await response.body?.cancel?.().catch(() => {});
      if (!location) {
        return { ok: false, status: response.status, reason: "Redirect response missing Location header." };
      }
      if (hop === maxRedirects) {
        return { ok: false, status: response.status, reason: `Exceeded ${maxRedirects} redirects.` };
      }
      try {
        currentUrl = assertSafeDownloadUrl(new URL(location, currentUrl).toString(), "Redirect target", allowLocalhostHttp);
      } catch (error) {
        return { ok: false, status: response.status, reason: error.message };
      }
      continue;
    }

    if (response.status !== 200) {
      await response.body?.cancel?.().catch(() => {});
      return { ok: false, status: response.status, reason: `Unexpected HTTP status ${response.status}.` };
    }

    const contentType = String(response.headers?.get?.("content-type") ?? "").toLowerCase();
    if (contentType.includes("text/html") || contentType.includes("application/xhtml+xml")) {
      await response.body?.cancel?.().catch(() => {});
      return { ok: false, status: response.status, reason: `Unexpected HTML response (${contentType}).` };
    }

    const bytes = Buffer.from(await response.arrayBuffer());
    if (typeof expectedSize === "number" && expectedSize > 0 && bytes.byteLength !== expectedSize) {
      return {
        ok: false,
        status: response.status,
        actualSize: bytes.byteLength,
        reason: `Downloaded byte length ${bytes.byteLength} != expected ${expectedSize}.`,
      };
    }

    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    return { ok: true, status: response.status, bytes, actualSize: bytes.byteLength, sha256 };
  }

  return { ok: false, reason: "Redirect loop terminated." };
}

export async function verifyAnonymousAssetSha256(
  url,
  { expectedSha256, expectedSize, maxRedirects = 5, fetchImpl = fetch, allowLocalhostHttp = false } = {},
) {
  const result = await downloadAnonymousAssetBytes(url, {
    expectedSize,
    maxRedirects,
    fetchImpl,
    allowLocalhostHttp,
  });
  if (!result.ok) {
    return result;
  }

  if (expectedSha256 && result.sha256 !== expectedSha256) {
    return {
      ok: false,
      status: result.status,
      actualSize: result.actualSize,
      actualSha256: result.sha256,
      reason: `SHA-256 mismatch at ${url}: expected ${expectedSha256}, got ${result.sha256}.`,
    };
  }

  return {
    ok: true,
    status: result.status,
    actualSize: result.actualSize,
    actualSha256: result.sha256,
  };
}

export async function uploadAssetToCnbRelease({
  cnbReleaseId,
  tagName,
  assetName,
  filePath,
  size,
  sha256,
  contentType = "application/octet-stream",
  overwrite = false,
  cnbRepo = DEFAULT_CNB_REPO,
  cnbToken,
  apiBaseUrl = DEFAULT_CNB_API_BASE_URL,
  webBaseUrl = DEFAULT_CNB_WEB_BASE_URL,
  existingAssets = [],
  fetchImpl = fetch,
  allowLocalhostHttp = false,
  retryDelayMs = 1000,
}) {
  const expectedUrl = buildCnbAssetDownloadUrl(tagName, assetName, { webBaseUrl, cnbRepo });
  const existing = existingAssets.find((item) => item?.name === assetName);

  if (!overwrite && existing) {
    if (Number(existing.size) !== size) {
      throw new Error(
        `Immutable CNB asset '${assetName}' in release '${tagName}' has conflicting size (${existing.size} != ${size}); refusing to skip or overwrite.`,
      );
    }

    const check = await verifyAnonymousAssetSha256(expectedUrl, {
      expectedSha256: sha256,
      expectedSize: size,
      fetchImpl,
      allowLocalhostHttp,
    });
    if (!check.ok) {
      throw new Error(
        `Existing immutable CNB asset '${assetName}' in release '${tagName}' failed content verification (${check.reason}); refusing to skip or overwrite.`,
      );
    }

    return { status: "skipped-existing", url: expectedUrl };
  }

  const normalizedApiBase = apiBaseUrl.replace(/\/+$/, "");
  const normalizedRepo = cnbRepo.replace(/^\/+|\/+$/g, "");
  const initUrl = `${normalizedApiBase}/${normalizedRepo}/-/releases/${encodeURIComponent(cnbReleaseId)}/asset-upload-url`;

  const initResponse = await fetchImpl(initUrl, {
    method: "POST",
    headers: buildCnbApiHeaders(cnbToken, { "Content-Type": "application/json" }),
    body: JSON.stringify({
      asset_name: assetName,
      size,
      overwrite: true,
      ttl: 0,
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!initResponse.ok) {
    const text = await initResponse.text();
    throw new Error(`CNB asset-upload-url failed (${initResponse.status}): ${text}`);
  }

  const { upload_url: uploadUrl, verify_url: verifyUrl } = await initResponse.json();
  if (!uploadUrl || !verifyUrl) {
    throw new Error("CNB asset-upload-url response missing upload_url or verify_url.");
  }

  const fileBytes = fs.readFileSync(filePath);
  const putResponse = await fetchImpl(uploadUrl, {
    method: "PUT",
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(size),
    },
    body: fileBytes,
    signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
  });

  if (!putResponse.ok) {
    const text = await putResponse.text();
    throw new Error(`CNB COS PUT upload failed (${putResponse.status}): ${text}`);
  }
  await putResponse.body?.cancel?.().catch(() => {});

  const resolvedVerifyUrl = new URL(verifyUrl, normalizedApiBase);
  resolvedVerifyUrl.searchParams.set("ttl", "0");

  const verifyResponse = await fetchImpl(resolvedVerifyUrl.toString(), {
    method: "POST",
    headers: buildCnbApiHeaders(cnbToken),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!verifyResponse.ok) {
    const text = await verifyResponse.text();
    throw new Error(`CNB asset verify failed (${verifyResponse.status}): ${text}`);
  }
  await verifyResponse.body?.cancel?.().catch(() => {});

  const check = await verifyAnonymousSha256WithRetry(
    expectedUrl,
    { expectedSha256: sha256, expectedSize: size, fetchImpl, allowLocalhostHttp },
    retryDelayMs,
  );
  if (!check.ok) {
    throw new Error(`CNB anonymous asset SHA-256 verification failed for ${expectedUrl}: ${check.reason}`);
  }

  return { status: "uploaded", url: expectedUrl };
}

function isTransientVerificationFailure(result) {
  if (!result || result.ok) return false;
  if (typeof result.status === "number") {
    return result.status === 404 || result.status === 429 || result.status >= 500;
  }
  return !result.actualSha256 && result.actualSize === undefined;
}

export async function verifyAnonymousSha256WithRetry(url, options, retryDelayMs = 1000, maxAttempts = 5) {
  let lastResult;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    lastResult = await verifyAnonymousAssetSha256(url, options);
    if (lastResult.ok || !isTransientVerificationFailure(lastResult) || attempt === maxAttempts) {
      return lastResult;
    }
    if (retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
    }
  }
  return lastResult;
}
