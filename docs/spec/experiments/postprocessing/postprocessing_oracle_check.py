import sys, filecmp
import os; os.makedirs("/tmp/m4h_oracle_out", exist_ok=True)
sys.path.insert(0, '/Users/mmurphy/data/mad4hatter_bench/spec/experiments/postprocessing')
import postprocessing_oracle as P
W='/Users/mmurphy/data/mad4hatter_bench/runs/pipeline_test_dataset/native-seeded/work/'
O='/tmp/m4h_oracle_out/'
def cmp(a,b): print(('SAME ' if filecmp.cmp(a,b,shallow=False) else 'DIFF ')+b)
P.collapse(W+'d7/f0f8a065ea62706ccc46c14c395453/dada2.clusters.txt', O+'collapsed.txt')
cmp(O+'collapsed.txt', W+'cf/735d2f866e0c6e7eb1013426d9403a/clusters.concatenated.collapsed.txt')
P.filter_asvs(W+'71/c0ab1165ae576e7adbc3e87568e5fd/alignments.txt', O+'filtered.txt')
cmp(O+'filtered.txt', W+'56/3d6260b923bb25325598a9f0b8e2e2/filtered.alignments.txt')
ref=P.read_fasta(W+'65/68b87302616dc7e545e77f058e9fa7/reference.fasta')
P.write_fasta80(O+'hp.mask', {k:P.homomask(v) for k,v in ref.items()})
cmp(O+'hp.mask', W+'1e/f770488c9d6ed2bde683d215cb4147/refseq.homopolymer.fasta.mask')
masks=[W+'b2/994c095eaf6404eb5abdffb8474246/reference.fasta.2.7.7.80.10.25.3.mask', W+'1e/f770488c9d6ed2bde683d215cb4147/refseq.homopolymer.fasta.mask']
P.mask_sequences(O+'filtered.txt', masks, O+'masked.txt')
cmp(O+'masked.txt', W+'7a/46e73d20bdb8f5c733c523d3400a15/masked.alignments.txt')
P.build_pseudocigar(O+'filtered.txt', O+'pc.unmasked.txt'); cmp(O+'pc.unmasked.txt', W+'0d/0c924e970b4d0c6fd876ea1f9afbc3/alignments.pseudocigar.unmasked.txt')
P.build_pseudocigar(O+'masked.txt', O+'pc.masked.txt'); cmp(O+'pc.masked.txt', W+'7a/137d6f623ccde9a40ed5baca56ff28/alignments.pseudocigar.masked.txt')
P.build_alleletable(W+'9d/9539bcf98fab1c57c6aa6aa89675a5/amplicon_info.tsv', O+'collapsed.txt', O+'pc.masked.txt', O+'pc.unmasked.txt', O+'masked.txt', O+'allele_data.txt', O+'allele_data_collapsed.txt')
R='/Users/mmurphy/data/mad4hatter_bench/runs/pipeline_test_dataset/native-seeded/results/'
cmp(O+'allele_data.txt', R+'allele_data.txt'); cmp(O+'allele_data_collapsed.txt', R+'allele_data_collapsed.txt')
