export interface MarkdownExportInput { fileName: string; content: string }
/** Exact binary snapshot, including UTF-8 files with BOM or non-text outputs. */
export interface FileExportInput { fileName: string; base64: string }
/** An existing output's identity; main asks Engine to resolve it again. */
export interface OutputExportReference { wikiPath: string; revision: string }
export interface OutputExportSource { file: string; fileName: string; revision: string; bytes: number }
export type MarkdownExportResult =
  | { status: 'saved'; path: string; bytes: number }
  | { status: 'cancelled' }
  | { status: 'error'; message: string };
