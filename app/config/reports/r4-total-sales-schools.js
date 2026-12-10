// Total Sales Report by Schools Name: the Total Sales matrix (Report 4) for the
// collections with "school" in their name only. Shipping and Poly Bag never appear.
import { DATE_RANGE_MODES } from "../schema.js";
import { totalSalesMatrixReport } from "./r4-total-sales-matrix.js";

export const totalSalesSchoolsReport = {
  id: "R4a",
  key: "totalSalesSchools",
  label: "Total Sales Report by Schools Name",
  route: "/app/report-total-sales-schools",
  phase: 2,
  hasScreen: true,
  description: "Total sales of a period for the school collections only (any collection with \"school\" in its name), with locations across the top and row, column and grand totals. Downloads as an Excel file.",

  scope: { schools: "only" },
  matrix: totalSalesMatrixReport.matrix,

  filters: [
    { key: "dateRange", ref: "dateRange", mode: DATE_RANGE_MODES.SINGLE, required: true },
  ],
};
