import random, sys
random.seed(int(sys.argv[1]) if len(sys.argv) > 1 else 1)
N = int(sys.argv[2]) if len(sys.argv) > 2 else 3000
def rnd(n, alpha="ACGT"): return ''.join(random.choice(alpha) for _ in range(n))
def mutate(r):
    s = list(r)
    for _ in range(random.randint(0, 4)):
        op = random.random(); k = random.randrange(len(s) + 1)
        if op < 0.35 and s: s[min(k, len(s)-1)] = random.choice("ACGT")
        elif op < 0.65 and len(s) > 1: del s[min(k, len(s)-1): min(k, len(s)-1) + random.randint(1, 3)]
        else: s[k:k] = list(rnd(random.randint(1, 3), random.choice(["ACGT", "A", "AT", "CG"])))
    return ''.join(s) or "A"
for _ in range(N):
    m = random.random()
    if m < 0.5:
        r = rnd(random.randint(3, 40), random.choice(["ACGT", "AC", "AT", "A", "ACG"]))
        s = mutate(r)
    elif m < 0.8:
        r = rnd(random.randint(1, 10), random.choice(["ACGT", "AC"])); s = rnd(random.randint(1, 10), random.choice(["ACGT", "AC"]))
    else:
        u = rnd(random.randint(1, 4)); r = u * random.randint(2, 8); s = mutate(r)
    print(r, s)
