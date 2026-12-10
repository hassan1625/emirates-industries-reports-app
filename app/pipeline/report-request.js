// Validates and normalises a report request from the request screen (Dev Plan
// Step 24). Driven entirely by the report's config: whichever filters the
// config lists are the filters accepted here, so the screen and the backend
// cannot drift apart. The server always runs this; the browser is not trusted.
import { getReportFilters, getReportOptions } from "../config/index.js";
import { STORE_TIME_ZONE } from "../config/store.js";
import { DATE_RANGE_MODES } from "../config/schema.js";
import { defaultFieldKeys, getSelectableFields, hasFieldSelection } from "../config/field-selection.js";
import { daysBetween, endOfDayUtc, isValidDateString, priorYearRange, startOfDayUtc } from "./dates.js";

// Longest date range accepted. A year of this store is about 37,000 orders; two
// years would still be fine, anything beyond is almost certainly a mistake.
export const MAX_RANGE_DAYS = 800;

const SELECT_TYPES = new Set(["multiSelect", "singleSelect"]);

const cleanList = (value) => [...new Set((Array.isArray(value) ? value : value == null ? [] : [value]).map((v) => String(v).trim()).filter(Boolean))];

// One period of dates -> { from, to, timeZone, start, end } or an error message.
function parsePeriod({ from, to } = {}, timeZone) {
  if (!isValidDateString(from) || !isValidDateString(to)) return { error: "Dates must be real calendar dates" };
  if (from > to) return { error: "The start date must not be after the end date" };
  if (daysBetween(from, to) > MAX_RANGE_DAYS) return { error: `Choose a range of at most ${MAX_RANGE_DAYS} days` };
  return { period: { from, to, timeZone, start: startOfDayUtc(from, timeZone), end: endOfDayUtc(to, timeZone) } };
}

// input:   { dateRange: { from, to }, comparison?: { from, to }, filters: { [filterKey]: string[] }, fields?: string[] }
// options: { allowedOptions: { [filterKey]: string[] }, timeZone }
// Returns { ok: true, value } or { ok: false, errors: { [filterKey]: message } }.
// A yearly-pair report (Reports 3 and 5) compares two periods. `dateRange` and
// `comparison` are the two (the comparison defaults to the same dates one year back);
// value.range is the later one, value.compareRange the earlier one, and value.window
// the one stretch of time that covers both, which is what the data export fetches.
export function parseReportRequest(reportKey, input = {}, { allowedOptions = {}, timeZone = STORE_TIME_ZONE } = {}) {
  const errors = {};
  const value = { reportKey, range: null, compareRange: null, window: null, filters: {}, fields: null, options: {}, ignored: [] };

  for (const filter of getReportFilters(reportKey)) {
    if (filter.type === "dateRange") {
      const yearly = filter.mode === DATE_RANGE_MODES.YEARLY_PAIR;
      if (filter.mode !== DATE_RANGE_MODES.SINGLE && !yearly) {
        errors[filter.key] = `Date range mode "${filter.mode}" is not supported on this screen yet`;
        continue;
      }
      const { from, to } = input.dateRange ?? {};
      if (!from || !to) {
        if (filter.required) errors[filter.key] = "Choose a start and an end date";
        continue;
      }
      const current = parsePeriod({ from, to }, timeZone);
      if (current.error) {
        errors[filter.key] = current.error;
        continue;
      }
      value.range = current.period;
      if (!yearly) continue;

      // The second period: the one chosen, else the same dates a year earlier. The two
      // can be any periods (this year and last year, or two past years); whichever
      // starts first is the earlier one.
      const chosen = input.comparison?.from && input.comparison?.to ? { from: input.comparison.from, to: input.comparison.to } : null;
      const other = parsePeriod(chosen ?? (isValidDateString(from) && isValidDateString(to) ? priorYearRange({ from, to }) : {}), timeZone);
      if (other.error) {
        errors.comparison = `Period 1: ${other.error.charAt(0).toLowerCase()}${other.error.slice(1)}`;
      } else if (other.period.from <= current.period.to && current.period.from <= other.period.to) {
        errors.comparison = "The two periods must not overlap";
      } else {
        const [earlier, later] = other.period.from < current.period.from ? [other.period, current.period] : [current.period, other.period];
        value.range = later;
        value.compareRange = earlier;
        value.window = { start: earlier.start, end: later.end };
      }
      continue;
    }

    if (!SELECT_TYPES.has(filter.type)) continue;
    const chosen = cleanList(input.filters?.[filter.key]);

    // A filter with no data source on this plan is accepted but never applied.
    if (filter.available === false) {
      if (chosen.length) value.ignored.push(filter.key);
      continue;
    }
    if (filter.type === "singleSelect" && chosen.length > 1) {
      errors[filter.key] = "Choose only one";
      continue;
    }
    const allowed = allowedOptions[filter.key];
    const unknown = allowed ? chosen.filter((v) => !allowed.includes(v)) : [];
    if (unknown.length) {
      errors[filter.key] = "One of the selected options no longer exists; reload the page";
      continue;
    }
    if (filter.required && chosen.length === 0) {
      errors[filter.key] = "Choose an option";
      continue;
    }
    if (chosen.length) value.filters[filter.key] = chosen; // empty means "everything"
  }

  // Yes/no options (only for reports that offer them). Only the report's own keys are
  // read; anything not sent is off unless the config says otherwise.
  for (const option of getReportOptions(reportKey)) {
    const sent = input.options?.[option.key];
    value.options[option.key] = sent === undefined || sent === null ? Boolean(option.default) : sent === true;
  }

  // Field selection (only for reports that offer it). Omitting `fields` means
  // the defaults; sending an empty list is a mistake, not "everything".
  if (hasFieldSelection(reportKey)) {
    const selectable = getSelectableFields(reportKey);
    if (input.fields === undefined || input.fields === null) {
      value.fields = defaultFieldKeys(reportKey);
    } else {
      const chosen = cleanList(input.fields);
      const known = new Set(selectable.map((f) => f.key));
      const unavailable = new Set(selectable.filter((f) => !f.available).map((f) => f.key));
      if (chosen.some((key) => !known.has(key))) {
        errors.fields = "One of the selected fields does not exist; reload the page";
      } else {
        value.ignored.push(...chosen.filter((key) => unavailable.has(key)).map((key) => `field:${key}`));
        // Config (column) order, never the order the browser sent.
        value.fields = selectable.filter((f) => f.available && chosen.includes(f.key)).map((f) => f.key);
        if (value.fields.length === 0) errors.fields = "Choose at least one field";
      }
    }
  }

  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value };
}

// Human-readable filter choices for the "Request" sheet and the job record:
// [{ key, label, values: [display text] }] for every filter that has chosen
// values. `options` is the same { [filterKey]: [{ value, label }] } the screen
// uses; a value without a known label is shown as it is.
export function describeFilters(reportKey, filters = {}, options = {}, chosenOptions = {}) {
  const ticked = getReportOptions(reportKey)
    .filter((option) => chosenOptions[option.key])
    .map((option) => ({ key: option.key, label: option.summaryLabel ?? option.label, values: option.summaryValues ?? ["Yes"] }));
  return [...describeSelectFilters(reportKey, filters, options), ...ticked];
}

function describeSelectFilters(reportKey, filters = {}, options = {}) {
  return getReportFilters(reportKey)
    .filter((filter) => filters[filter.key]?.length)
    .map((filter) => {
      const labelOf = new Map((options[filter.key] ?? []).map((o) => [o.value, o.label]));
      return { key: filter.key, label: filter.label, values: filters[filter.key].map((value) => labelOf.get(value) ?? value) };
    });
}
