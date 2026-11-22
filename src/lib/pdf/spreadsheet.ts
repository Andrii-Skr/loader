import * as XLSX from "xlsx";
import * as codepages from "xlsx/dist/cpexcel";

// SheetJS's ESM entry requires explicit codepage tables for legacy CP1251 XLS files.
XLSX.set_cptable(codepages);

export { XLSX };
