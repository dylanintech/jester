#!/bin/sh
# Draws hat.html with Chrome, at twice the size and more that the logo needs, and trims it.
cd "$(dirname "$0")" && tmp=$(mktemp -d)
"${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}" --headless=new --user-data-dir="$tmp/chrome" --hide-scrollbars --enable-logging=stderr \
  --default-background-color=00000000 --window-size=1600,1280 --screenshot="$tmp/hat.png" "file://$PWD/hat.html" 2>&1 | grep -i "console.*error\|ERROR: 0" 
magick "$tmp/hat.png" -trim +repage -resize x700 -depth 8 -strip ../stickers/hat.png
rm -r "$tmp"
