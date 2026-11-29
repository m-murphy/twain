import random
random.seed(7)
def rand_aln():
    L=random.randint(1,25); ref=[];q=[]
    for _ in range(L):
        t=random.random()
        if t<0.15: ref.append('-'); q.append(random.choice('ACGT'))
        elif t<0.3: ref.append(random.choice('ACGT')); q.append('-')
        else:
            b=random.choice('ACGT'); ref.append(b); q.append(b if random.random()<0.7 else random.choice('ACGT'))
    return ''.join(ref),''.join(q)
with open('pc_cases.tsv','w') as f:
    f.write('refseq\thapseq\n')
    for _ in range(3000):
        r,q=rand_aln()
        # mask: replace random non-gap ref chars with N in runs
        r=list(r)
        for _ in range(random.randint(0,3)):
            s=random.randrange(len(r)); e=min(len(r),s+random.randint(1,5))
            for i in range(s,e):
                if r[i]!='-': r[i]='N'
        f.write(''.join(r)+'\t'+q+'\n')
with open('hp_cases.txt','w') as f:
    for _ in range(4000):
        L=random.randint(1,30); s=''
        while len(s)<L: s+=random.choice('ACGT')*random.choice([1,1,1,2,3,5,6,7,9])
        f.write(s+'\n')
    for s in ['AAAAAA','AAAAAAAAAA','CAAAAAA','AAAAAAC','AAAAAACTTTTTT','AAAAAACCTTTTTT','GAAAAAACTTTTTTTATTTTTTTTG','NACGT','ACGTN','A','AC']:
        f.write(s+'\n')
with open('mh_cases.tsv','w') as f:
    f.write('refseq\thapseq\tpos\n')
    for _ in range(3000):
        r,q=rand_aln()
        n=sum(c!='-' for c in r)
        if n==0: continue
        P=sorted(set(random.randint(1,n) for _ in range(random.randint(1,6))))
        f.write(r+'\t'+q+'\t'+','.join(map(str,P))+'\n')
