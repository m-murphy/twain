import sys; sys.path.insert(0,'/Users/mmurphy/data/mad4hatter_bench/spec/experiments/postprocessing'); import postprocessing_oracle as P
bad=0
for i,l in enumerate(open('pc_R.tsv')):
    if i==0: continue
    r,q,pc=l.rstrip('\n').split('\t')
    if P.pseudocigar(r,q)!=pc:
        bad+=1
        if bad<6: print('PC',r,q,pc,P.pseudocigar(r,q))
print('pc mismatches',bad)
bad=0
for i,l in enumerate(open('mh_R.tsv')):
    if i==0: continue
    r,q,pos,mr,mh=l.rstrip('\n').split('\t')
    S=set(map(int,pos.split(',')))
    if P.mask_refseq(r,S)!=mr or P.mask_hapseq(r,q,S)!=mh:
        bad+=1
        if bad<6: print('MH',r,q,pos,mr,mh,P.mask_refseq(r,S),P.mask_hapseq(r,q,S))
print('mask mismatches',bad)
bad=0
for l in open('hp_R.tsv'):
    s,o=l.rstrip('\n').split('\t')
    if P.homomask(s)!=o:
        bad+=1
        if bad<10: print('HP',s,o,P.homomask(s))
print('hp mismatches',bad)
