#!/usr/bin/env bash
# Installs whisper.cpp + ffmpeg (Homebrew) and downloads a Whisper model for live transcription.
# Usage: npm run setup-whisper            (large-v3-turbo, ~550 MB, best accuracy)
#        MODEL=base.en npm run setup-whisper   (~150 MB, faster, less accurate)
set -euo pipefail
cd "$(dirname "$0")/.."
MODEL="${MODEL:-large-v3-turbo-q5_0}"
command -v brew >/dev/null || { echo "Homebrew is required: https://brew.sh"; exit 1; }
command -v whisper-server >/dev/null || brew install whisper-cpp
command -v ffmpeg >/dev/null || brew install ffmpeg
mkdir -p models
FILE="models/ggml-${MODEL}.bin"
if [ -f "$FILE" ]; then echo "Model already present: $FILE"; exit 0; fi
echo "Downloading $FILE…"
curl -L --fail --progress-bar -o "$FILE.part" "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${MODEL}.bin"
mv "$FILE.part" "$FILE"
echo "Done. Restart the server (npm start) and turn on Transcribe in the Frequencies panel."
