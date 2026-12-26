#!/bin/sh
# Makes assets/*.png from the cut-outs in tools/stickers. Needs ImageMagick.
# A cell of the terminal is 20x40 here; jester scales each piece to the cells it really has.
set -e
cd "$(dirname "$0")/stickers"
out=../../assets
tmp=$(mktemp -d)

# ── the logo: the hat, then six letters, tilted and just overlapping ──
i=0
place() { # name height angle x y
  i=$((i + 1))
  magick "$1.png" -resize "x$2" -background none -rotate "$3" +repage \( +clone -background black -shadow 55x5+3+5 \) +swap -background none -layers merge +repage "$tmp/$i.png"
  set -- "$tmp/$i.png" "$4" "$5"
  echo "$1 -geometry +$2+$3 -composite" >> "$tmp/list"
}
place hat 306 -5 30 40
place J 318 -4 512 26
place E1 322 3 852 24
place S 312 -3 1178 36
place T 330 4 1492 18
place E2 316 -3 1788 34
place R 322 4 2108 20
eval magick -size 2500x400 xc:none $(cat "$tmp/list") -trim +repage -resize x280 -strip -quality 90 "$out/logo.webp"

# ── the tent ──
# Stripes of parchment and cloth with a gold braid down each seam. stripes <parchment> <cloth> <height>
magick braid.png -crop 40x150+4+20 +repage \( +clone -flip \) -append -resize 5x "$tmp/braid.png"
stripes() {
  magick \( parchment.png -crop "$1x$3+20+0" +repage \) \( -size "5x$3" "tile:$tmp/braid.png" \) \( cloth.png -crop "$2x$3+60+10" +repage \) \( -size "5x$3" "tile:$tmp/braid.png" \) +append "$tmp/stripes.png"
}
# A pole and its mirror, so it runs on for ever: 3 cells by 4.
stripes 17 33 80
magick "$tmp/stripes.png" \( +clone -flip \) -append -depth 8 -strip "$out/pole.png"
# The roof, 6 cells wide: a gold flower with its garnet, and half a chain to the next on each side.
stripes 25 25 40
magick "$tmp/stripes.png" \( +clone \) +append "$tmp/roof.png"
magick swag.png -resize 120x "$tmp/swag.png"
# (The garnet is a little larger than life, or it would be lost.)
magick rosette.png -crop 100x86+143+134 +repage \( -size 100x86 xc:black -fill white -draw 'ellipse 50,43 45,38 0,360' -blur 0x1 \) -alpha off -compose CopyOpacity -composite -modulate 135,125 "$tmp/garnet.png"
magick rosette.png \( "$tmp/garnet.png" -resize 165% \) -gravity center -compose over -composite -resize 62x "$tmp/flower.png"
hang() { # what is hung over the roof's stripes, or over a pole
  magick -size 120x80 xc:none "$1" -geometry +0+0 -composite \( "$tmp/swag.png" \( +clone -background black -shadow 70x1.5+1+2 \) +swap -background none -layers merge +repage \) -geometry -60+12 -composite \( "$tmp/swag.png" \) -geometry +60+12 -composite \( "$tmp/flower.png" \( +clone -background black -shadow 80x2+1+2 \) +swap -background none -layers merge +repage \) -geometry +27+8 -composite -crop 120x80+0+0 +repage -depth 8 -strip "$2"
}
hang "$tmp/roof.png" "$out/roof.png"
# The same over a pole, for the corners.
magick -size 120x80 xc:none "$tmp/roof.png" -geometry +0+0 -composite \( "$out/pole.png" -crop 60x40+0+40 +repage \) -geometry +0+40 -composite "$tmp/corner.png"
hang "$tmp/corner.png" "$out/corner.png"
# The floor: the stripes again under a braid.
magick "$tmp/roof.png" \( braid.png -crop 44x330+0+0 +repage -rotate 90 -resize x9 -crop 60x9+0+0 +repage \( +clone -flop \) +append \) -geometry +0+0 -composite -depth 8 -strip "$out/floor.png"
# A flag for each top corner, 4 cells by 2, its foot over the pole: cloth on a braid, a clasp, a garnet.
magick cloth.png -crop 42x26+40+30 +repage -modulate 140,110 \( -size 42x26 xc:black -fill white -draw 'polygon 0,1 41,4 31,13 41,23 0,25' -blur 0x.4 \) -alpha off -compose CopyOpacity -composite "$tmp/cloth.png"
magick -size 5x46 "tile:$tmp/braid.png" "$tmp/mast.png"
magick clasp.png -background none -rotate 63 -trim +repage -gravity center -crop 84%x72%+0+0 +repage -resize 25x26! "$tmp/foot.png"
magick "$tmp/garnet.png" -resize 18x "$tmp/ball.png"
magick -size 80x80 xc:none "$tmp/cloth.png" -geometry +33+13 -composite "$tmp/mast.png" -geometry +29+10 -composite "$tmp/foot.png" -geometry +19+54 -composite "$tmp/ball.png" -geometry +22+1 -composite -depth 8 -strip "$out/flag.png"
rm -r "$tmp"
