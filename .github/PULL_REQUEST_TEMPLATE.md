## Mod Submission / Update / Revocation · 模组投稿 / 更新 / 吊销

<!--
Three distribution paths / 三条分发路径：
1. Self-Hosted / 自托管：维护自己的 index.json，用户可在 Everywhere 模组页右上角自行添加源。
2. Official Registry / 入官方源（本仓库）：自建 .zip 并提交到此仓库（默认 PR 更新；符合门槛后可申请自动更新）。
3. Managed Source / 托管源码：将源码提交到 https://github.com/Sylinko/everywhere-mods 由官方 CI 统一构建发布。
-->

- **Change Type / 变更类型**: <!-- New Mod / Version Update / Revocation / Other -->
- **Mod ID / 模组 ID**: <!-- e.g. alice.note-pad -->
- **Version / 版本号**: <!-- e.g. 1.0.0 -->
- **Mod Source / Homepage / 源码或主页**: <!-- URL to your mod repository -->

## Checklist / 提交检查清单

- [ ] `mods/<mod-id>/mod.json` validates against [`schemas/mod.schema.json`](../schemas/mod.schema.json)（or `revocations.json` validates against [`schemas/revocations.schema.json`](../schemas/revocations.schema.json)）
- [ ] Mod ID is author-scoped lowercase (`^[a-z0-9]+(?:[._-][a-z0-9]+)*$`) and does **not** use reserved prefixes (`everywhere`, `sylinko`) or reserved Everywhere/Sylinko/Evy brand artwork / 未使用保留前缀或官方品牌素材
- [ ] `versions[].sourceUrl` points to an immutable `https://` release `.zip` archive with a matching lowercase 64-hex `sha256` / 指向不可变 HTTPS Release `.zip` 且 `sha256` 匹配
- [ ] Existing safe versions in `versions[]` are preserved (append new versions rather than overwriting history, enabling user rollback) / 保留历史安全版本以便回滚
- [ ] Icon (if included in the archive) is `<= 128 KiB` / 图标文件不超过 128 KiB
- [ ] Tested locally with Everywhere or `Everywhere.Modding.Sdk` (and CI `pr-validate` passes) / 已本地验证且 `pr-validate` 通过
- [ ] *(Recommended / 推荐)* Built with GitHub Actions + SLSA Build Provenance (`actions/attest-build-provenance`); see [`docs/autoupdate-and-provenance.md`](../docs/autoupdate-and-provenance.md)
