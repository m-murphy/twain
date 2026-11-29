import random; random.seed(11)
def rnd(n): return ''.join(random.choice("ACGT") for _ in range(n))
for _ in range(300):
    # realistic-ish: reference with homopolymers / STRs
    parts = []
    while sum(map(len, parts)) < random.randint(150, 300):
        r = random.random()
        parts.append(rnd(random.randint(3, 12)) if r < .6 else random.choice("ACGT") * random.randint(3, 9) if r < .8 else rnd(random.randint(2, 3)) * random.randint(2, 6))
    ref = ''.join(parts); s = list(ref)
    for _ in range(random.randint(0, 6)):
        k = random.randrange(len(s)); op = random.random()
        if op < .4: s[k] = random.choice("ACGT")
        elif op < .7: del s[k:k + random.randint(1, 6)]
        else: s[k:k] = list(s[k] * random.randint(1, 4) if random.random() < .5 else rnd(random.randint(1, 6)))
    if random.random() < .2: s = s[random.randint(0, 5):]
    if random.random() < .2: s = s[:len(s) - random.randint(0, 5)]
    print(ref, ''.join(s))
