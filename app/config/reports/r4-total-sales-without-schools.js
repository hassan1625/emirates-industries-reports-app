// Total Sales Report by Without Schools Name: the Total Sales matrix (Report 4) for the
// collections WITHOUT "school" in their name (sales with no collection included).
// Shipping and Poly Bag never appear.
import { DATE_RANGE_MODES } from "../schema.js";
import { totalSalesMatrixReport } from "./r4-total-sales-matrix.js";

export const totalSalesWithoutSchoolsReport = {
  id: "R4b",
  key: "totalSalesWithoutSchools",
  label: "Total Sales Report by Without Schools Name",
  route: "/app/report-total-sales-without-schools",
  phase: 2,
  hasScreen: true,
  description: "Total sales of a period for the collections that do not have \"school\" in their name, with locations across the top and row, column and grand totals. Downloads as an Excel file.",

  scope: { schools: "without" },
  matrix: totalSalesMatrixReport.matrix,

  filters: [
    { key: "dateRange", ref: "dateRange", mode: DATE_RANGE_MODES.SINGLE, required: true },
  ],
};
