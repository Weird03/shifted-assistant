#!/bin/sh
# Adds the Mac files to a GitHub release that the Windows CI job already drafted (push tag vX.Y.Z first).
# Usage: scripts/release-mac.sh 0.3.3        (run from the repo root after `cd app && npm run dist:mac`)
set -e
V="$1"; [ -n "$V" ] || { echo "usage: $0 <version>"; exit 1; }
REPO=Weird03/shifted-assistant
D="app/dist"
OUT="$(mktemp -d)"
cp "$D/Shifted Assistant-$V-arm64.dmg"      "$OUT/Shifted-Assistant-$V-mac-apple-chip.dmg"
cp "$D/Shifted Assistant-$V.dmg"            "$OUT/Shifted-Assistant-$V-mac-intel.dmg"
cp "$D/Shifted Assistant-$V-arm64-mac.zip"  "$OUT/Shifted-Assistant-$V-mac-apple-chip.zip"
cp "$D/Shifted Assistant-$V-mac.zip"        "$OUT/Shifted-Assistant-$V-mac-intel.zip"
# checksums: the Windows lines from CI plus these
gh release download "v$V" -R $REPO -p SHA256SUMS.txt -O "$OUT/win-sums.txt" --clobber
( cat "$OUT/win-sums.txt"; cd "$OUT" && shasum -a 256 Shifted-Assistant-$V-mac-*.dmg Shifted-Assistant-$V-mac-*.zip ) > "$OUT/SHA256SUMS.txt"
rm "$OUT/win-sums.txt"
cat "$OUT/SHA256SUMS.txt"
for f in "$OUT"/*; do
  n=0
  until gh release upload "v$V" -R $REPO "$f" --clobber >/dev/null 2>&1; do
    n=$((n+1)); [ $n -lt 5 ] || { echo "upload failed: $f"; exit 1; }; echo "retrying $(basename "$f")"
  done
  echo "uploaded $(basename "$f")"
done
mkdir -p "releases/$V" && cp "$OUT"/*.dmg "releases/$V/"
