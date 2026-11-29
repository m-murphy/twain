import sys; sys.path.insert(0, sys.argv[1]); from model import align
seen = {}
for line in open(sys.argv[2]):
    p, s = line.split(); a, b, sc = align(p, s); ra, rb, _ = align(p[::-1], s[::-1])
    if (a, b) == (ra[::-1], rb[::-1]) or len(p) > 14: continue
    key = ('-' in a, '-' in b, a.startswith('-') or b.startswith('-'), a.endswith('-') or b.endswith('-'))
    if seen.get(key, 0) < 2:
        seen[key] = seen.get(key, 0) + 1
        print(f"{p}\t{s}\t{a}\t{b}\t{int(sc)}\tmirror:{ra[::-1]}|{rb[::-1]}")
