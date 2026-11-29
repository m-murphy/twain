#!/usr/bin/env python3
"""Build a self-contained deck: embed every <img src="figX_name.png"> as base64.

Usage: build_deck.py SRC.html OUT.html   (paths relative to this folder)
"""
import base64
import pathlib
import re
import sys

here = pathlib.Path(__file__).parent
src, out = (here / a for a in sys.argv[1:3])
html = src.read_text()
html = re.sub(r'src="(fig\w+\.png)"',
              lambda m: 'src="data:image/png;base64,' + base64.b64encode((here / m[1]).read_bytes()).decode() + '"', html)
out.write_text(html)
print(f"{out.name}: {out.stat().st_size // 1024} KB")
