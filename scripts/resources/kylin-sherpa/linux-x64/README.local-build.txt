sherpa-onnx Linux AMD64 compatibility rebuild for Kylin V10 SP1

This directory contains a local build of the official sherpa-onnx 1.13.8
Node-API binding. The source is unchanged from official npm gitHead
11afbd009a7f8c08f4bcf2fc1b265d0df4670fbf. Only sherpa-onnx.node was rebuilt.
The three shared libraries and JavaScript package files are byte-identical
to the official npm tarball, whose registry integrity hash was verified.

Why rebuilt:
The official AMD64 binding requires GLIBC_2.32 and GLIBCXX_3.4.29. The
Kylin V10 SP1 environment reported by the user has glibc 2.31. Rebuilding
only the binding with GCC 10 on Debian Bullseye reduces those requirements
to GLIBC_2.14 and GLIBCXX_3.4.26 without changing engine versions.

Build inputs and reproducibility:
- source/ contains the required original upstream source and API header.
- source-files.json records upstream Git blob hashes; every blob verified.
- node-addon-api/package contains verified official node-addon-api 8.3.1.
- build.sh compiles the same translation-unit list as upstream CMakeLists.
- Runtime: Node 24.20.0 headers, Debian GCC 10.2.1, glibc 2.31.
- Run in Debian Bullseye AMD64 with GCC 10 and Node 24.20.0 headers:
  bash build.sh /path/to/original/sherpa-onnx-linux-x64 /tmp/sherpa-rebuild
- The first directory supplies the original 1.13.8 engine libraries.
  BUILD-MANIFEST.json records their expected hashes. This source folder
  does not duplicate those libraries. Output goes to the second directory.
- The resulting binding uses $ORIGIN to locate the original engine libs.
- LICENSES/ contains the required upstream Apache-2.0 and MIT notices.

Validation:
The original sherpa-onnx-node 1.13.8 wrapper loads in the glibc 2.31 image
and exposes OfflineRecognizer and Vad. Native engine version is 1.13.8,
commit 11afbd00, ONNX Runtime 1.28.2. See load-verification.json.
Real Chinese transcription passed through Web and Desktop Host on glibc
2.31. Desktop fake-microphone capture also populated an unsent chat draft.
This is a local compatibility build, not a separately published upstream
release. The package version remains 1.13.8 to preserve wrapper ABI.
