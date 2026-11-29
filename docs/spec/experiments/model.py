"""Reference model of Biostrings 2.68.1 pairwiseAlignment (type=global, no quality),
transcribed from src/align_pairwiseAlignment.c + R/PairwiseAlignments-class.R."""
import sys
INF = float("inf")
MATCH, MISMATCH, OPEN, EXT = 2.0, -1.0, 8.0, 5.0

def sub(a, b):
    return MATCH if a == b else MISMATCH

def align(p, s):
    p, s = p.upper(), s.upper()
    n1, n2 = len(p), len(s)
    assert n1 >= 1 and n2 >= 1
    # Arrays indexed [i][j], i = pattern suffix length, j = subject suffix length.
    S = [[-INF] * (n2 + 1) for _ in range(n1 + 1)]
    D = [[-INF] * (n2 + 1) for _ in range(n1 + 1)]   # gap in pattern (consumes subject)
    I = [[-INF] * (n2 + 1) for _ in range(n1 + 1)]   # gap in subject (consumes pattern)
    S[0][0] = 0.0; D[0][0] = -OPEN
    for i in range(0, n1 + 1):
        I[i][0] = -OPEN - i * EXT
    for j in range(1, n2 + 1):
        D[0][j] = D[0][j - 1] - EXT
    tS = {}; tD = {}; tI = {}
    for j in range(1, n2 + 1):
        sc = s[n2 - j]
        for i in range(1, n1 + 1):
            pc = p[n1 - i]
            v = sub(pc, sc)
            a0, a1, a2 = S[i-1][j-1], D[i-1][j-1], I[i-1][j-1]
            if a0 >= max(a1, a2): tS[i-1, j-1] = 'S'; S[i][j] = a0 + v
            elif a1 >= a2:        tS[i-1, j-1] = 'D'; S[i][j] = a1 + v
            else:                 tS[i-1, j-1] = 'I'; S[i][j] = a2 + v
            b0, b1, b2 = S[i][j-1], D[i][j-1], I[i][j-1]
            if b1 > max(b0, b2) - OPEN: tD[i-1, j-1] = 'D'; D[i][j] = b1 - EXT
            elif b0 >= b2:              tD[i-1, j-1] = 'S'; D[i][j] = b0 - OPEN - EXT
            else:                       tD[i-1, j-1] = 'I'; D[i][j] = b2 - OPEN - EXT
            c0, c1, c2 = S[i-1][j], D[i-1][j], I[i-1][j]
            if c2 > max(c0, c1) - OPEN: tI[i-1, j-1] = 'I'; I[i][j] = c2 - EXT
            elif c0 >= c1:              tI[i-1, j-1] = 'S'; I[i][j] = c0 - OPEN - EXT
            else:                       tI[i-1, j-1] = 'D'; I[i][j] = c1 - OPEN - EXT
    f0, f1, f2 = S[n1][n2], D[n1][n2], I[n1][n2]
    if f0 >= max(f1, f2): st, score = 'S', f0
    elif f1 >= f2:        st, score = 'D', f1
    else:                 st, score = 'I', f2
    # Traceback: walks original strings left->right. Emit columns directly.
    a, b = n1 - 1, n2 - 1
    ap, as_ = [], []
    while a >= 0 and b >= 0:
        pi, si = n1 - 1 - a, n2 - 1 - b
        if st == 'S':
            ap.append(p[pi]); as_.append(s[si]); st = tS[a, b]; a -= 1; b -= 1
        elif st == 'D':
            ap.append('-'); as_.append(s[si]); st = tD[a, b]; b -= 1
        else:
            ap.append(p[pi]); as_.append('-'); st = tI[a, b]; a -= 1
    # leftovers: trailing end gap
    pi, si = n1 - 1 - a, n2 - 1 - b
    for k in range(pi, n1): ap.append(p[k]); as_.append('-')
    for k in range(si, n2): ap.append('-'); as_.append(s[k])
    # NOTE: Biostrings rebuilds end gaps as [gaps][prefix]...; for leading runs where both
    # an I-run and a D-run occur before the first S, ordering would differ (never optimal here).
    return ''.join(ap), ''.join(as_), score

if __name__ == "__main__":
    for line in sys.stdin:
        p, s = line.split()
        a, b, sc = align(p, s)
        print(p, s, a, b, int(sc) if sc == int(sc) else sc, sep="\t")
