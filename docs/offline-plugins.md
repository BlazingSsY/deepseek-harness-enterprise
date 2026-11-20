---
description: "Prepare local npm packages for the official plugin installer and migrate older offline ZIP archives."
---

# Local plugin packages

English | [中文](offline-plugins.zh.md)

## Summary

The plugin page accepts npm package names, GitHub repositories, local directories, and npm tarballs such as `.tgz` files through the official installer. A local package uses the same dependency and script handling as other installation sources. A local path alone does not guarantee installation without network access.

## Table of Contents

- [Prepare a local package](#prepare-a-local-package)
- [Install and verify](#install-and-verify)
- [Earlier ZIP archives](#earlier-zip-archives)

<a id="prepare-a-local-package"></a>

## Prepare a local package

Obtain the plugin's published npm tarball or a prepared local package directory. A plugin bundle declares `dsh.bundle.patch` in `package.json` and includes that patch and the runtime files it references. A source checkout that still needs compilation, dependency downloads, or installation scripts is not a self-contained offline package. Follow the publisher's build instructions before transfer and preserve its licenses.

For an isolated deployment, prepare runtime dependencies and any models for the target operating system and architecture. Keep host-provided peer dependencies separate from bundled dependencies. Test the exact package with the intended application version on a matching machine without network access; an npm tarball can still require downloads or builds. [The plugin manager](../packages/boot/plugin-manager/README.md#use-this-package) owns dependency, script-approval and version-check behavior.

<a id="install-and-verify"></a>

## Install and verify

1. Copy the directory or `.tgz` to the machine running the Host. For a remote Web application, this is the server, not the computer displaying its browser page.
2. Open **Plugins → Add plugin** and enter the package's absolute local path. The same field accepts an npm package spec or GitHub repository when that source is reachable. Review the package and trust information before installing.
3. Check the installation result and enable the bundle. If the installer requires dependency scripts, review the named packages before approving them. A failed dependency download is not evidence that the local archive contains everything needed.
4. Exercise the plugin and restart the application when requested. Verify its configuration and resources after restart. Deployment owners perform this acceptance on each supported target; preserving a tarball alone does not establish runtime compatibility.

The [plugin-page reference](../packages/client/ui-plugin-manager/README.md#use-this-package) describes installation progress, cancellation, errors, and updates. Keep the original package and any resources needed for recovery.

<a id="earlier-zip-archives"></a>

## Earlier ZIP archives

The custom `dsh-offline-plugin` ZIP upload and resource-binding APIs are no longer available. The old format is documented at the [published Kylin rc.2 tag](https://github.com/BlazingSsY/deepseek-harness-kylin/blob/v0.2.1-rc.2-kylin.2/docs/offline-plugins.md). It is historical documentation, not a current installation method.

Previously installed plugins retain their profile dependencies and configuration. Preserve `.plugin-manager/offline/` and existing resource directories: package paths and configuration may still refer to them. Follow the [migration guide](https://github.com/BlazingSsY/deepseek-harness-kylin/blob/v0.2.2-rc.1-kylin.1/docs/upgrade-guide/v0.2.1-rc.2/offline-plugin-replacement/guide.md) to remove retired installer configuration.
