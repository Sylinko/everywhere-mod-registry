# Everywhere Official Mod Registry

Declarative catalog and release-mirror automation for the **Everywhere** official mod repository, served symmetrically over **GitHub Releases** and **CNB (`cnb.cool`)** with ECDSA P-256 index and artifact signatures.

> [!NOTE]
> **Declarative Index Only**: This repository stores only published mod manifests (`mods/<mod-id>/mod.json`) and generates the signed official `index.json`. It does **not** host mod source code or accept bug reports / feature requests.
> - **Want source hosting, community showcase, AI mod builder prompts, or to request a mod?** Visit [`Sylinko/everywhere-mods`](https://github.com/Sylinko/everywhere-mods).
> - **Prefer full independence?** Generate and sign your own `index.json` with `Everywhere.Modding.Sdk build-index` and host it anywhere over HTTPS — no PR or review required.

## Architecture Overview

- **Pure declarative Git repo**: Git tracks only [`registry.json`](registry.json) and per-mod manifest definitions under `mods/<mod-id>/mod.json`. Mod `.zip` archives and extracted documentation assets are never committed to Git.
- **Dual-source symmetric `release` layout**:
  - Primary index: `https://github.com/Sylinko/everywhere-mod-registry/releases/download/index/index.json`
  - Mirror index (China mainland acceleration): `https://cnb.cool/sylinko/everywhere-mod-registry/-/releases/download/index/index.json`
  - Each mod version `<mod-id>-<version>` is published as an immutable release containing the verified `.zip` package plus flattened `readme.<lang>.md`, `license.*`, and `third-party-*` files resolved via `../<tag>/<asset>` on both endpoints.
  - Because `HttpModSource` in Everywhere races primary and mirror endpoints (Happy-Eyeballs) and caches via `ETag`, clients overseas automatically pick GitHub while users in mainland China hit CNB directly without routing through Cloudflare.
- **Supply-chain & key isolation**:
  - Pull requests run [`.github/workflows/pr-validate.yml`](.github/workflows/pr-validate.yml) with read-only permissions (no signing key, no CNB token): every mod package is downloaded, checked against its declared `sha256`, validated with `Everywhere.Modding.Sdk`, and test-indexed unsigned.
  - Merging to `main` triggers [`.github/workflows/publish.yml`](.github/workflows/publish.yml) inside the protected `registry-publish` Environment:
    1. Builds the signed index (`release` layout using deterministic `<mod-id>-<normalized-version>` tags).
    2. Publishes and verifies every immutable mod version release asset (`.zip` + flattened docs) by exact SHA-256 and anonymous HTTP download on **both** GitHub Releases and CNB Releases before touching `index.json` (existing immutable assets with mismatched digests fail loudly instead of being skipped or overwritten).
    3. Cuts over the rolling `index` release sequentially (`CNB` first via in-place overwrite, then `GitHub` after backing up the previous `index.json` with automatic rollback on upload or verification failure—minimizing the brief delete-before-upload switch window inherent to GitHub Release asset replacement).

## Submitting or Updating a Mod (Pull Request)

1. Build and test your `.zip` mod archive using [`Everywhere.Modding.Sdk`](https://www.nuget.org/packages/Everywhere.Modding.Sdk).
   - Ensure the package `mod.json` has a non-empty localized description, valid compatibility range, and if `icon` is set, the icon file size is **≤ 32 KiB** (required for inline `release` layout icons).
2. Publish your `.zip` archive on an immutable `https://` release URL (for example your own GitHub Release) and compute its lowercase SHA-256 digest.
3. Add or update `mods/<your-mod-id>/mod.json`:

   ```json
   {
     "$schema": "../../schemas/mod.schema.json",
     "id": "acme.hello-world",
     "category": "utilities",
     "labels": ["featured"],
     "keywords": ["hello", "demo", "示例"],
     "versions": [
       {
         "version": "1.0.0",
         "sourceUrl": "https://github.com/acme/hello-world/releases/download/v1.0.0/acme.hello-world-1.0.0.zip",
         "sha256": "<64-lowercase-hex-sha256>",
         "channels": ["stable"]
       }
     ]
   }
   ```

4. Respect [`TRADEMARK.md`](https://github.com/Sylinko/Everywhere/blob/main/TRADEMARK.md): third-party mods must not use `everywhere` (or any `everywhere.`, `everywhere-`, or `everywhere_` prefix) or any identifier containing `sylinko` in any position.

## Official Mod Registry Metadata

- **Public Key**: `ecdsa-p256:MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEAlgoMGN5pYww1yECXqjJWYUsrGzy+yKm8NzfQEVkpX+dbQEUjjXR7RQhXQ1edydLxSNZGs8QCuyliIbhPDpgdg==`
- **Primary Index URL**: `https://github.com/Sylinko/everywhere-mod-registry/releases/download/index/index.json`
- **Mirror Index URLs**: `https://cnb.cool/sylinko/everywhere-mod-registry/-/releases/download/index/index.json`

## Maintainer Setup

1. Generate the signing key pair offline using `Everywhere.Modding.Sdk`:
   ```bash
   dotnet Everywhere.Modding.Sdk.dll keygen registry-signing.pem registry-signing.pub
   ```
2. In **GitHub** (`Sylinko/everywhere-mod-registry` → **Settings → Environments**), create the **`registry-publish`** environment restricted to the **`main`** branch (with required reviewers enabled), and add:
   - Secret `MOD_REGISTRY_SIGNING_PRIVATE_KEY`: full PEM contents of `registry-signing.pem`
   - Secret `CNB_TOKEN`: CNB token with release/tag write access on `sylinko/everywhere-mod-registry`
3. Delete local plaintext copies of `registry-signing.pem` after storing it in a secure offline backup / GitHub Environment Secret.
4. In **`Sylinko/Everywhere`** repository variables (`vars`), set:
   - `OFFICIAL_MOD_SOURCE_URL`: `https://github.com/Sylinko/everywhere-mod-registry/releases/download/index/index.json`
   - `OFFICIAL_MOD_SOURCE_MIRRORS`: `https://cnb.cool/sylinko/everywhere-mod-registry/-/releases/download/index/index.json`
   - `OFFICIAL_MOD_SOURCE_PUBLIC_KEY`: contents of `registry-signing.pub` (`ecdsa-p256:...`)

## License

This registry repository configuration, schemas, and automation scripts are licensed under the **Apache License, Version 2.0** ([`LICENSE`](LICENSE)). Individual mods referenced in `mods/` remain licensed under their respective authors' terms declared inside each mod package.
