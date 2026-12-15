#!/usr/bin/env bash
# Rebuilds luts/hdr_<peak>.bin: how libplacebo (the renderer of mpv and VLC) shows HDR10 on an SDR
# screen, sampled on a 65x65x65 grid of PQ-encoded BT.2020 RGB values.
# Needs ffmpeg with libplacebo + libx265 and a Vulkan driver (e.g. lavapipe), Python 3 with numpy.
set -euo pipefail
cd "$(dirname "$0")/.."
T=$(mktemp -d)
python3 - "$T" <<'PY'
import sys, numpy as np
N = 65; i = np.arange(N) / (N - 1)
r, g, b = np.meshgrid(i, i, i, indexing='ij')                 # r slowest, b fastest
codes = np.round(np.stack([r, g, b], -1).reshape(N, N * N, 3) * 1023).astype('<u2')
open(sys.argv[1] + '/grid.gbrp10', 'wb').write(b''.join(codes[..., k].tobytes() for k in (1, 2, 0)))
PY
for P in 1000 2000 4000 10000; do
  ffmpeg -v error -y -f rawvideo -pix_fmt gbrp10le -s 4225x65 -r 1 -i "$T/grid.gbrp10" -c:v libx265 \
    -x265-params "lossless=1:log-level=error:colorprim=bt2020:transfer=smpte2084:colormatrix=gbr:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(${P}0000,1):max-cll=${P},400" \
    -color_primaries bt2020 -color_trc smpte2084 -colorspace rgb "$T/grid_$P.mkv"
  ffmpeg -v error -y -init_hw_device vulkan -i "$T/grid_$P.mkv" \
    -vf "libplacebo=colorspace=bt709:color_primaries=bt709:color_trc=iec61966-2-1:range=pc:format=rgb48le:peak_detect=0:dithering=-1:contrast_recovery=0" \
    -frames:v 1 -f rawvideo -pix_fmt rgb48le "$T/out_$P.rgb48"
  python3 - "$T/out_$P.rgb48" "luts/hdr_$P.bin" <<'PY'
import sys, numpy as np
a = np.fromfile(sys.argv[1], '<u2').astype(float) / 65535
open(sys.argv[2], 'wb').write(np.round(a * 255).clip(0, 255).astype(np.uint8).tobytes())
PY
done
rm -rf "$T"
echo "tables written to luts/"
