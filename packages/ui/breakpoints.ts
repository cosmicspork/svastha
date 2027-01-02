// The widths at which a page changes shape, in CSS pixels. Media queries cannot
// read a variable, so the stylesheets repeat these numbers;
// breakpoints.test.ts fails on one that is neither.

/** The rail replaces the bloom, and lists open beside their items. */
export const TABLET = 720
/** The rail carries its labels, and Today gets its side column. */
export const DESKTOP = 1100
