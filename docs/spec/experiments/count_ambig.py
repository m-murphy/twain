import sys; sys.path.insert(0, sys.argv[1]); from model import align
n = amb = 0
for line in open(sys.argv[2]):
    p, s = line.split(); a, b, sc = align(p, s); ra, rb, rsc = align(p[::-1], s[::-1])
    n += 1; assert sc == rsc
    if (a, b) != (ra[::-1], rb[::-1]): amb += 1
print(f"{amb}/{n} pairs have >=2 co-optimal alignments (left/right mirror differ)")
