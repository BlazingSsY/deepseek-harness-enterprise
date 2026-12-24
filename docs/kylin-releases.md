---
description: "Version and asset rules for maintaining the private Kylin Desktop releases."
---

# Kylin release management

English | [中文](kylin-releases.zh.md)

## Summary

Maintainers use this reference to associate each private Kylin release with a source revision and four verified desktop packages: AMD64 and ARM64 DEB packages and portable AppImage archives. Application versions, distribution revisions, and plugin versions remain distinct.

For independent desktop deployments without Internet access, use the [intranet configuration and acceptance guide](intranet-use.md).

## Table of Contents

- [Versions and tags](#versions-and-tags)
- [Source and assets](#source-and-assets)
- [Release verification](#release-verification)
- [Automation](#automation)

<a id="versions-and-tags"></a>

## Versions and tags

`main` carries development. Each release uses an annotated Git tag in the form `v<applicationVersion>-kylin.<revision>` and a GitHub Release attached to that tag. Alpha and release-candidate application versions use prereleases. Published tags are immutable; corrections receive a new revision rather than moving a tag or replacing its assets.

Desktop release records are grouped by application version. Each record identifies the tagged source, the build revision embedded in the binaries, and the SHA-256 digest of each of the four packages. See the [0.2.1-rc.5 record](../releases/kylin/dsh0.2.1-rc.5/v0.2.1-rc.5-kylin.1.json) and the [0.2.2-rc.1 enterprise baseline record](../releases/kylin/dsh0.2.2-rc.1/v0.2.2-rc.1-kylin.1.json).

Increment the distribution revision for another release of the same application version, and restart it at `1` for a new application version. A Git tag alone does not make a DEB package newer: rebuild with an increased package version when package-manager upgrades are required. Plugins maintain their own package versions and declare compatibility in their npm package metadata. See [local plugin packages](offline-plugins.md) for preparation and installation.

Set `DSH_KYLIN_REVISION` to the same positive integer for both desktop architectures. For example, application version `0.2.1-rc.5` with revision `1` labels all four desktop filenames with `0.2.1-rc.5-kylin.1` and gives DEB packages version `0.2.1~rc.5-kylin.1`, while plugin compatibility still uses application version `0.2.1-rc.5`. Desktop records `dshKylinRevision` and `dshKylinVersion` in its packaged manifest. Omitting the variable or setting it to the empty string `""` labels all four desktop artifacts with the fixed `-kylin` suffix (for example, `0.1.2-kylin`) and sets `distributionRevision` to `null` in build metadata (the packaged manifest omits the numeric revision field); whitespace-only, whitespace-padded, zero, negative, fractional, leading-zero, and unsafe integer values are rejected. With the fixed `-kylin` suffix, regular releases should simply increment the application version; if a hotfix repackage is ever required for the same application version, explicitly set a positive integer `DSH_KYLIN_REVISION` (for example, `1`) so `apt`/`dpkg` and enterprise auto-updates can distinguish the packages.

Back up application data and check each installed plugin’s application version requirements before upgrading. Plugins that satisfy the plugin compatibility baseline remain usable after upgrading the application version without extra action; only plugins for which the user previously enabled a manual force-exemption bound to the exact host version require re-confirming the exemption on the plugins page after upgrading.

<a id="source-and-assets"></a>

## Source and assets

Git stores source, lockfiles, build scripts, required build resources, licenses, and small release records. Release Assets contain only the four desktop packages: two DEB packages and two portable `.AppImage.tar.gz` archives. Do not build or upload Web offline archives or upload new plugin archives for these releases. Keep checksums, asset records, and sanitized verification evidence locally or in the source repository; do not upload them as auxiliary attachments. Personal profiles, API keys, dependency caches, test home directories, and raw authenticated logs are excluded. The Kylin release configuration supplies the DEB `Maintainer` field.

Each application release covers DEB and the portable AppImage archive on AMD64 and ARM64. Each retained release record identifies asset filenames, byte lengths, and SHA-256 values. These upload rules do not control GitHub's automatically generated source archive links. Web application code and the frontend used by Desktop remain supported by their existing build and verification paths.

For third-party plugins available as public npm packages, link the original authors' packages and exact tested versions from the application Release body. Extensions maintained within this distribution ship with the desktop applications. This release process requires no self-hosted registry or republication of third-party packages; inherited publication workflows remain disabled. Verify package availability and compatibility before recommending installation. Distribute required model resources with instructions for the plugin that consumes them; the application does not apply ZIP resource bindings.

The Release body contains the version and installation notes, verification limits, and plugin compatibility table. For each plugin, distinguish its own version, the application requirements declared in its package metadata, and the application versions and targets actually tested. State required model services or bundled resources, and do not infer compatibility with untested versions.

<a id="release-verification"></a>

## Release verification

The portable archive contains one folder with the AppImage, a `JZ Harness.desktop` launcher, the DeepSeek icon and a README. Users extract it to a permanent, writable location that allows execution and double-click the launcher. The launcher starts the AppImage in the same folder, installs the icon for the current user, and selects extract-and-run mode when FUSE 2 is unavailable. The folder contents must stay together.

AppImage users can select **Application → Create Application Menu Shortcut** after moving the executable to a permanent location. This explicit action registers a separate per-user entry and a readable icon without replacing the installed DEB entry. If the file moves, run it from the new location and create the shortcut again. Replace old pinned taskbar shortcuts with the new application-menu entry. Registration reports conflicts and I/O failures; it does not download anything or change application data.

Pin the source revision, dependency lockfile, build environment, and target architecture before building. The Bullseye builder installs the official Node 24.21.0 binaries using the architecture-specific checksums from the primary-runtime lock, retaining glibc 2.31 for native compilation. The [Kylin Desktop packager](../apps/desktop/scripts/package-kylin.ts) produces the DEB and AppImage files; the CI helper wraps each AppImage in its portable archive. Follow [local plugin packaging guidance](offline-plugins.md) for separately distributed npm packages.

Supply the enterprise client settings for each Linux build in a private `apps/desktop/enterprise.local.json` or through `DSH_ENTERPRISE_AUTH_BASE`, `DSH_ENTERPRISE_GATEWAY_BASE`, and `DSH_ENTERPRISE_CLIENT_KEY`. Each nonblank variable overrides its local field. Set `schema` to `1` in the local file and use HTTPS addresses without user information, queries, or fragments. For optional model capabilities, `DSH_ENTERPRISE_MODELS_JSON` takes precedence over `DSH_ENTERPRISE_MODELS_FILE`, followed by the local `models` array. The packager writes and verifies `resources/runtime/enterprise/enterprise.json` for DEB and AppImage, including when `--skip-prepare` reuses the runtime. Keep local inputs out of source control.

Verify startup and official local-package installation for all four desktop packages, then check plugin operation and configuration persistence after restart. Test any package advertised for disconnected use without network access, including dependency resolution and permitted installation scripts. Check archive permissions and native-library compatibility for both architectures. Record the environment and any untested physical hardware, browser, sandbox, or AppImage launch behavior explicitly; retain sanitized evidence locally or in the source repository.

Prepare a draft Release, write the release and compatibility notes in its body, attach the four tested desktop packages, and verify their uploaded bytes against the retained checksums before publishing. Product corrections produce a new release and new checksums. This reference defines the release process; it does not provide an automatic publishing command.

After publication and the source push succeed, retain release files, checksums and verification evidence outside disposable containers before removing this project's completed build or test containers and obsolete Docker images. Select exact container and image identities, preserve unrelated resources and images needed by active tasks, and do not run a global prune. Cleanup does not remove historical release assets or records.

<a id="automation"></a>

## Automation

This private repository enables GitHub Actions only for its dedicated Kylin build workflow. The inherited workflows include upstream CI, external API tests, npm/PyPI publishing, Cloudflare previews, and Pages deployment; their credentials and runner settings are not configured for this distribution. Keep every inherited workflow individually disabled. Product publication uses this repository's private GitHub Releases and does not publish the application packages to public registries.

The manual [Package Kylin AppImage workflow](../.github/workflows/kylin-package.yml) accepts a complete pushed commit SHA and an optional positive distribution revision. Leaving the revision empty produces the fixed `-kylin` suffix; when specifying a positive integer revision, select an unused revision before dispatch. The source must contain this workflow and its helper. Separate native x64 and ARM64 runners use the pinned Bullseye builder, frozen dependencies, official artifacts, focused tests, packaged-runtime smoke checks and the subsequent type check; x64 also runs `doc-sync`. Each runner then wraps the final AppImage in its portable `.AppImage.tar.gz` folder archive, requires the archive entries, modes and AppImage bytes to match the fixed layout, and starts the extracted launcher once with `--appimage-offset`, the AppImage runtime option answered before the extract-and-run fallback that the FUSE-less builder triggers. Each successful architecture retains its AppImage, DEB, portable archive, source commit, lockfile digest, byte sizes and SHA-256 values as an Actions artifact for one day. The workflow does not create tags or Releases, upload Release Assets, or publish packages.

Before retaining artifacts, each Ubuntu runner extracts its final AppImage and runs the [local plugin browser scenario](../apps/web/tests/README.md) against the bundled Electron, Host, frontend and pnpm. Chromium runs on Ubuntu, outside the Bullseye builder. The scenario checks local diagnostics, the official Add plugin form, local-directory installation, plugin rendering and persistence after restart. It verifies that its self-contained fixture does not request an npm registry; this does not establish disconnected installation for arbitrary third-party packages. A failed scenario stops artifact upload; a successful scenario adds GUI evidence to the build record after rechecking the application checksums.

Each Ubuntu runner launches the final AppImage under Xvfb with its native Electron shell and Linux compatibility enabled. The [native desktop smoke check](../apps/desktop/scripts/smoke-kylin-native.mjs) waits for the conversation area and new-session control before checking rendering during window resizing, software compositing, X11 selection, and Desktop Host exit after normal application close. A loading or failure page cannot satisfy workspace readiness. The runner then installs the matching DEB, checks installed file hashes, repeats plugin installation and restart with its installed Host and frontend, and runs the same native workspace and exit checks. Candidate artifacts are retained only after both packages pass; sanitized results are retained separately, and any failure blocks publication.

The smoke requests Chromium sandboxing so automation does not add disabling arguments. It checks that the packaged `AppRun` matches the pinned generator, compares the user-namespace probe with the observed `--no-sandbox` behavior, and requires the renderer's sandbox setting. This verifies the [inherited launcher policy](../apps/desktop/README.md#linux-compatibility), including its conditional fallback; it does not certify operating-system sandbox enforcement. Unexpected launcher contents or a `--no-sandbox` result inconsistent with the probe fail the check.

A repository administrator owns Actions enablement and the action allowlist; a maintainer with Actions write access can enable and dispatch this workflow. Keep the workflow token at `contents: read`, allow only its referenced GitHub actions, and do not supply publishing credentials to build jobs. Before dispatch, confirm that every inherited workflow is individually disabled. Enabling this manual workflow does not require changing their triggers or enabling them.

A successful build, browser scenario and native desktop smoke must be established by their Actions run. These checks use Ubuntu runners and AppImage extraction mode; they do not verify physical Kylin or HiSilicon hardware, FUSE launch, or independently network-isolated operation. Complete the release verification above before uploading its release packages to a draft Release; keep the checksum and verification records outside Release Assets.

## Dev Note

None.
