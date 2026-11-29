# Lab-control truth

- `mixture_strains.csv`: strain sets. DS1–6 (2 strains), TS1–6 (3), QS1–3 (5), 7S1 (7).
- `mixture_percentages.csv`: compositions, applied to the strains in order. DC1–11 (2-strain,
  1/99 … 99/1), TC1–6, QC1–5, 7C1–4.
  A sample named `DS2-DC10-1000` is V1S 98% + U659 2% at 1,000 parasites/µL. SeekDeep-era names
  use digits instead: `2S1-2C3-x1000` is DS1 + DC3. Names with `_or_` (e.g. `DS4-DC4_or_DS6-DC3`)
  are ambiguous; skip them.
- `paper_truth_D1.csv`: expected allele per strain (3D7, DD2, HB3, FCR3, V1S, W2, U659, D10, D6)
  at 166 D1 loci, as masked pseudo-CIGARs on the old v4 locus names (map with
  `panel/D1.1/target_id_conversion_table.tsv`; positions need no shift). Built from monoclonal
  samples (pool=false, OMEGA_A 1e-120, major allele > 90%). `from_mixtures=True` rows were
  inferred from mixtures.

Sources: lab share `shared/data_backup/mines/data/aragorn_media/data/projects/NamingConventions_Constants/`
and `.../AAD_MADH_paper/v4/` (readable via the arwen mount, not from CoreHPC).
