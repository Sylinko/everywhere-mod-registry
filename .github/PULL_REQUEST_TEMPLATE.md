## Mod Submission / Update

<!-- Submitting source code instead of a pre-built release archive? Submit to https://github.com/Sylinko/everywhere-mods under mods/community/<mod-id>/ instead. -->

- **Mod ID**: <!-- e.g. alice.note-pad -->
- **Version**: <!-- e.g. 1.0.0 -->
- **Mod Source / Homepage**: <!-- URL to your mod repository -->

## Checklist

- [ ] `mods/<mod-id>/mod.json` validates against [`schemas/mod.schema.json`](../schemas/mod.schema.json)
- [ ] Mod ID is author-scoped lowercase (`^[a-z0-9]+(?:[._-][a-z0-9]+)*$`) and does **not** use reserved prefixes (`everywhere`, `sylinko`) or reserved Everywhere/Sylinko/Evy brand artwork
- [ ] `versions[].url` points to an immutable `https://` release `.zip` archive with a matching lowercase 64-hex `sha256`
- [ ] Icon (if included in the archive) is `<= 32 KiB`
- [ ] Tested locally with Everywhere or `Everywhere.Modding.Sdk` (and CI `pr-validate` passes)
