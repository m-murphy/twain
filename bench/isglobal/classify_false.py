import sys,re,difflib
from collections import Counter,defaultdict
sys.path.insert(0, __import__("os").path.dirname(__import__("os").path.abspath(__file__)))
import score_isglobal as S
d,cig=S.load(); samples=sorted(d)
p3=[s for s in samples if re.search(r":N3D7_?(100[ab]|1K[ab])_|:N3D7(100K|10k)[abc]_", s)]
t3=S.strain_truth(d,p3); td=S.strain_truth(d,[s for s in samples if ":NDd2_" in s])
th=S.strain_truth(d,[s for s in samples if "100i" in s and "HB3" in s])
def edit(a,b):
    sm=difflib.SequenceMatcher(None,a,b,autojunk=False); n=0
    for o,i1,i2,j1,j2 in sm.get_opcodes():
        if o!="equal": n+=max(i2-i1,j2-j1)
    return n
def chimera(x,a,b):
    # x = prefix of a + suffix of b (or vice versa), exact
    for p,q in ((a,b),(b,a)):
        if len(x)==len(p)==len(q):
            for k in range(1,len(x)):
                if x[:k]==p[:k] and x[k:]==q[k:]: return True
    return False
cls=Counter(); share=defaultdict(list); recur=Counter(); bysample=Counter()
seen=defaultdict(set)
for s in samples:
    for t,al in d[s].items():
        for a in al: seen[(t,a)].add(s)
for s in samples:
    p=S.parse(s)
    if not p or p[1] in (0,100) or "k135_95" in s: continue
    to={"Dd2":td,"HB3":th}[p[0]]
    for t,al in d[s].items():
        if t not in t3 or t not in to: continue
        tot=sum(al.values())
        for a,n in al.items():
            if a in (t3[t],to[t]): continue
            e=min(edit(a,t3[t]),edit(a,to[t]))
            if t3[t]!=to[t] and chimera(a,t3[t],to[t]): c="chimera of 3D7+other"
            elif e==1: c="1 edit from a true allele"
            elif e<=3: c="2-3 edits"
            else: c=">3 edits"
            cls[c]+=1; share[c].append(n/tot); recur[(t,a)]+=1; bysample[s]+=1
print("false alleles by class (count, median share, n >=1%):")
for c,n in cls.most_common():
    v=sorted(share[c]); print(f"  {c:28s} {n:4d}  med {v[len(v)//2]:.3f}  >=1%: {sum(x>=0.01 for x in v)}")
print("\nrecurrence: false alleles seen in how many mixtures:",Counter(recur.values()).most_common())
top=recur.most_common(8)
for (t,a),n in top: print(f"  {n:2d} mixtures  {t}  cig={cig[(t,a)]}  in pure 3D7 samples? {any(x in seen[(t,a)] for x in p3)}")
