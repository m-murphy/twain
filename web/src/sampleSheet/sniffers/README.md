# Sample-sheet sniffers

Each `*.ts` module here default-exports a `SampleSheetSniffer` (see `../types.ts`); sniffer `id`s
must be unique. The manual-upload
producer offers every uploaded file's text to the sniffers in `order`; the first that returns a
non-null result supplies the layer's rows. Otherwise the generic TSV/CSV/grid parser runs.

Example: the Illumina `[Header]` / `[Data]` / `[BCLConvert_Data]` parser from `basespace-samplesheet`.
