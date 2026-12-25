#!/bin/bash
set -euo pipefail
native_source="$(cd "$(dirname "$0")" && pwd)"
engine_dir="${1:?Pass the original sherpa-onnx-linux-x64 1.13.8 directory}"
build_dir="${2:?Pass a new absolute build output directory}"
mkdir -p "$build_dir/objects" "$build_dir/runtime"
for library in libonnxruntime.so libsherpa-onnx-c-api.so libsherpa-onnx-cxx-api.so; do
  cp "$engine_dir/$library" "$build_dir/runtime/$library"
done
srcdir="$native_source/source/harmony-os/SherpaOnnxHar/sherpa_onnx/src/main/cpp"
export srcdir native_source build_dir
compile_one() {
  local name="$1"
  g++ -O2 -fPIC -std=c++17 -I/usr/local/include/node -I"$native_source/node-addon-api/package" -I"$native_source/source" -c "$srcdir/$name.cc" -o "$build_dir/objects/$name.o"
}
export -f compile_one
printf '%s\n' audio-tagging keyword-spotting non-streaming-asr non-streaming-speaker-diarization non-streaming-speech-denoiser non-streaming-tts offline-punctuation online-punctuation streaming-speech-denoiser sherpa-onnx-node-addon-api speaker-identification spoken-language-identification streaming-asr vad version wave-reader wave-writer resampler | xargs -n 1 -P 4 bash -c 'compile_one "$0"'
g++ -shared -o "$build_dir/runtime/sherpa-onnx.node" "$build_dir"/objects/*.o -L"$build_dir/runtime" -Wl,-rpath,'$ORIGIN' -lsherpa-onnx-c-api -lonnxruntime
strip "$build_dir/runtime/sherpa-onnx.node"
printf 'GLIBC baseline: '
readelf --version-info "$build_dir/runtime/sherpa-onnx.node" | grep -o 'GLIBC_[0-9.]*' | sort -V | tail -1
printf 'GLIBCXX baseline: '
readelf --version-info "$build_dir/runtime/sherpa-onnx.node" | grep -o 'GLIBCXX_[0-9.]*' | sort -V | tail -1
ldd "$build_dir/runtime/sherpa-onnx.node"
node -e 'const b=require(process.argv[1]); console.log("native exported function count:",Object.keys(b).length);console.log("native version:",b.version);' "$build_dir/runtime/sherpa-onnx.node"
