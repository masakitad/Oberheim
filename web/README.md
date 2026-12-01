# OB-8 Native — Web 版 (HAIRLINE-VIII)

ブラウザで動く OB-8 Native。ネイティブ版と **同じ DSP コード** (`Source/DSP/*.h`) を
WebAssembly にコンパイルし、AudioWorklet 上で鳴らしている。GUI は
`design_handoff_hairline_viii/` の仕様に沿って HTML / CSS / SVG で作り直したもの。

## 動かす

ビルド済みの `ob8.wasm` と `src/params.gen.js` をコミットしてあるので、`web/` を
静的ファイルとして配信するだけで動く (ビルド不要、依存パッケージなし)。

```sh
cd web
python3 -m http.server 8000     # → http://localhost:8000/
```

`file://` で直接開くと ES Modules / AudioWorklet が読み込めないので、必ず HTTP 経由で。
AudioWorklet は secure context 限定のため、公開時は HTTPS (localhost は例外) が必要。
静的ホスティング (GitHub Pages / Cloudflare Pages など) にそのまま置ける。

## 公開

`main` の `web/` が変わると `.github/workflows/pages.yml` が GitHub Pages に
デプロイする (手動実行は Actions タブの "Run workflow")。公開 URL:

<https://masakitad.github.io/Oberheim/>

初回だけリポジトリの Settings → Pages → Build and deployment → Source を
**GitHub Actions** にする必要がある。

## 機能

- 8 ボイス、4x オーバーサンプリング、Poly / Unison / Split / Double / Mono
- 全 80 パラメータ (FULL ビュー 16 セクション) と SIMPLE ビュー (TONE / MOTION / SPACE)
- Delay / Reverb / Granular のポスト FX
- 画面鍵盤 (マウス・タッチ、キーの下側ほど強いベロシティ)、PC キー
  `A`〜`K` / `W`〜`U` (`Z` `X` でオクターブ)
- Web MIDI 入力 (ヘッダの MIDI をクリックして許可)。Note / Pitch Bend / Aftertouch /
  CC 1, 7, 11, 64, 71–77, 120, 123
- パッチバンク 12 × 10。ネイティブ版の `.ob8bank` を読み書きできる
- 状態 (パラメータ・バンク) はブラウザの localStorage に自動保存

ノブ操作: ドラッグで回す / `Shift` で微調整 / ダブルクリックで初期値 / ホイール・矢印キーも可。

## 構成

```
web/
├── index.html / style.css
├── ob8.wasm                 ビルド成果物 (コミット対象)
├── build.sh                 params 生成 + wasm ビルド
├── engine/
│   ├── ob8_engine.cpp       OB8Processor の JUCE 非依存ポート (Source/DSP を include)
│   ├── gen/params_gen.h     生成物: パラメータ index の enum
│   └── shim/                Voice.h が include する JUCE ヘッダの空スタブ
├── src/
│   ├── params.gen.js        生成物: パラメータ表 + ファクトリープリセット
│   ├── store.js             パラメータストア (APVTS 相当) + MacroBridge のポート
│   ├── audio.js / worklet.js  AudioContext と AudioWorklet (wasm ホスト)
│   ├── controls.js          ノブ / セレクタ / トグル / 波形プレビュー
│   ├── keyboard.js / midi.js
│   ├── bank.js              パッチバンクと .ob8bank XML
│   └── main.js              パネル組み立て
└── tools/
    ├── gen-params.mjs       Source/Parameters.* と FactoryPresets.h をパース
    └── test-engine.mjs      wasm のオフライン スモークテスト
```

## ビルド

`Source/DSP/`、`Source/Parameters.*`、`Source/FactoryPresets.h`、`web/engine/` を
変更したら再ビルドして、生成物 (`ob8.wasm`, `src/params.gen.js`,
`engine/gen/params_gen.h`) も一緒にコミットする。

```sh
# Ubuntu
sudo apt install clang lld wasi-libc libc++-18-dev-wasm32 libclang-rt-18-dev-wasm32
web/build.sh
node web/tools/test-engine.mjs

# macOS: wasi-sdk を入れて
CXX=/opt/wasi-sdk/bin/clang++ web/build.sh
```

Emscripten は不要 (clang の `wasm32-wasi` ターゲット + wasm-ld を直接使う)。

## ネイティブ版との違い

- **オーバーサンプラ**: `juce::dsp::Oversampling` の代わりに自前の Kaiser 窓
  half-band FIR 2 段 (`HalfbandDecimator`)。阻止域 −90 dB 以下。
- **LFO レート**: ネイティブ版は LFO を host SR で prepare しつつ OS レートで回して
  いるため、実際にはパネル表示の 4 倍速で動く。プリセットがその挙動で調整されて
  いるので Web 版も同じ挙動を再現している (直すなら両方同時に)。
- **出力レベル**: ネイティブ同様リミッタなし。和音で 0 dBFS を超えるとブラウザ側で
  クリップするので VOLUME で調整する。
- **デノーマル**: wasm には FTZ が無いため、FX 入力に ±1e-18 のバイアスを足している。
- **パッチ読み込み**: RECALL 時にマクロ (TONE/MOTION/SPACE) は連動先を上書きしない。
  `view_mode` もリコールで変えない。
- **CC 120 (All Sound Off)**: Web 版は即時消音 (PANIC 相当)。ネイティブ版は CC 123 と同じ通常リリース。
- **Mono の noteOff**: Web 版は全ボイスを照合する (和音を押さえたまま Mono に切り替えても残らない)。
- **ポリアフタータッチ**: ネイティブ同様チャンネルアフタータッチ値を引き上げるだけ。
