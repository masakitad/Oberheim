#!/usr/bin/env bash
# Builds the web version's generated files:
#
#   src/params.gen.js   parameter table + factory presets (from Source/)
#   ob8.wasm            the DSP engine (Source/DSP/*.h compiled to WebAssembly)
#
# Both outputs are committed, so the web/ directory can be served as-is; run
# this script only after changing Source/DSP, Source/Parameters.*,
# Source/FactoryPresets.h or web/engine.
#
# Requirements: node, and clang with a wasm32-wasi C++ sysroot.
#   Ubuntu:  apt install clang lld wasi-libc libc++-18-dev-wasm32 libclang-rt-18-dev-wasm32
#   macOS:   install wasi-sdk (https://github.com/WebAssembly/wasi-sdk) and run
#            CXX=/opt/wasi-sdk/bin/clang++ ./build.sh
set -euo pipefail
cd "$(dirname "$0")"

CXX="${CXX:-clang++}"

node tools/gen-params.mjs

"$CXX" --target=wasm32-wasi ${WASI_SYSROOT:+--sysroot="$WASI_SYSROOT"} \
    -std=c++17 -O3 -ffast-math -fno-exceptions -fno-rtti -fvisibility=hidden \
    -mexec-model=reactor \
    -I ../Source -I engine -I engine/shim \
    -Wall -Wextra \
    -Wl,--strip-all -Wl,--gc-sections \
    -o ob8.wasm engine/ob8_engine.cpp

echo "built ob8.wasm ($(wc -c < ob8.wasm) bytes)"
