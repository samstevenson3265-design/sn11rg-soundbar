#!/usr/bin/env bash
# Makes the speaker test clips in app/clips/.
# Each clip is 5 seconds of band-limited pink noise in ONE channel of a
# 5.1 Dolby Digital Plus track (with a tiny black video so the TV plays it
# through its normal video pipeline and passes the audio to the soundbar).
#
#   mains: pink noise 500 Hz - 2 kHz at -20 dBFS RMS (standard calibration noise)
#   sub:   pink noise 30 - 80 Hz at -30 dBFS RMS (LFE is played 10 dB hotter)
#
# Needs ffmpeg with libx264 and the eac3 encoder. Run from the repo root:
#   bash tools/make-test-clips.sh
set -euo pipefail

OUT="app/clips"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$OUT"

noise() { # name lowcut highcut target_dbfs
  local name="$1" lo="$2" hi="$3" target="$4"
  ffmpeg -hide_banner -loglevel error -y \
    -f lavfi -i "anoisesrc=color=pink:sample_rate=48000:amplitude=0.5:seed=7:duration=5.2" \
    -af "highpass=f=${lo}:poles=2,highpass=f=${lo}:poles=2,lowpass=f=${hi}:poles=2,lowpass=f=${hi}:poles=2,atrim=start=0.2,asetpts=PTS-STARTPTS" \
    -c:a pcm_f32le "$TMP/${name}_raw.wav"
  local rms
  rms=$(ffmpeg -hide_banner -i "$TMP/${name}_raw.wav" -af astats=metadata=0 -f null - 2>&1 \
    | awk '/Overall/{o=1} o && /RMS level dB/{print $NF; exit}')
  local gain
  gain=$(awk -v t="$target" -v r="$rms" 'BEGIN{printf "%.2f", t - r}')
  ffmpeg -hide_banner -loglevel error -y -i "$TMP/${name}_raw.wav" \
    -af "volume=${gain}dB,afade=t=in:d=0.05,afade=t=out:st=4.95:d=0.05" \
    -c:a pcm_f32le "$TMP/${name}.wav"
}

clip() { # file channel source
  local file="$1" ch="$2" src="$3"
  ffmpeg -hide_banner -loglevel error -y \
    -f lavfi -i "color=c=black:s=320x180:r=5:d=5" \
    -i "$TMP/${src}.wav" \
    -filter_complex "[1:a]pan=5.1(side)|${ch}=c0[a]" \
    -map 0:v -map "[a]" \
    -c:v libx264 -profile:v baseline -pix_fmt yuv420p -tune stillimage \
    -c:a eac3 -b:a 384k -ar 48000 \
    -shortest -movflags +faststart \
    "$OUT/${file}.mp4"
  echo "made $OUT/${file}.mp4 ($ch)"
}

noise mains 500 2000 -20
noise sub 30 80 -30

clip front-left     FL  mains
clip centre         FC  mains
clip front-right    FR  mains
clip surround-left  SL  mains
clip surround-right SR  mains
clip subwoofer      LFE sub
