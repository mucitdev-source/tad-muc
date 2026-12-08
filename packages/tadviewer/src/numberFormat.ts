/**
 * Amounts stored as text (MUC, docs/PRD-produktivitas-konsultan.md F5).
 *
 * DuckDB reads "1.234.567,89" and "1,234,567.89" as VARCHAR, and TRY_CAST
 * turns them into NULL. These helpers look at sample values in the renderer
 * to tell which format a column uses; the conversion itself is
 * reltab.parseNumberExp (SQL), with the style decided here.
 */

export type AmountClass =
  | "id" // 1.234,5 / 1.234.567 : dot thousands, comma decimal
  | "en" // 1,234.5 / 1,234,567 / 1234.5 : comma thousands, dot decimal
  | "either" // 1.234 or 1,234: thousands or decimal, cannot tell
  | "plain" // 1234, -5 : no separator
  | "invalid";

export type StyleGuess = "id" | "en" | "ambiguous" | "none";

/** sign, currency and spacing stripped, as the SQL conversion does */
const core = (s: string): string =>
  s
    .trim()
    .replace(/^(Rp|IDR)\s*/i, "")
    .replace(/[()\s]|-$/g, "")
    .replace(/^[-+]/, "");

export const classifyAmount = (raw: string): AmountClass => {
  const t = core(String(raw));
  if (!/^[\d.,]+$/.test(t) || !/\d/.test(t)) return "invalid";
  const dots = (t.match(/\./g) || []).length;
  const commas = (t.match(/,/g) || []).length;
  if (dots === 0 && commas === 0) return "plain";
  if (dots > 0 && commas > 0) {
    const dec = t.lastIndexOf(".") > t.lastIndexOf(",") ? "." : ",";
    const thou = dec === "." ? "," : ".";
    const [intPart, frac, extra] = t.split(dec);
    if (extra !== undefined || !/^\d+$/.test(frac ?? "")) return "invalid";
    const grouped = new RegExp(`^\\d{1,3}(\\${thou}\\d{3})+$`);
    if (!grouped.test(intPart)) return "invalid";
    return dec === "," ? "id" : "en";
  }
  const sep = dots > 0 ? "." : ",";
  const n = dots + commas;
  const parts = t.split(sep);
  if (n > 1) {
    // several of one separator: only thousands groups make sense
    if (!new RegExp(`^\\d{1,3}(\\${sep}\\d{3})+$`).test(t)) return "invalid";
    return sep === "." ? "id" : "en";
  }
  const [a, b] = parts;
  if (a === "" || b === "") return "invalid";
  // "1.234": a thousands group or three decimals ("0.123" can only be decimal)
  if (b.length === 3 && a.length <= 3 && a[0] !== "0") return "either";
  // a single separator that is not a thousands group is the decimal
  return sep === "," ? "id" : "en";
};

/** the format of a column from sample values (empty values ignored) */
export const detectNumberStyle = (values: string[]): StyleGuess => {
  let id = 0;
  let en = 0;
  let either = 0;
  let plain = 0;
  for (const v of values) {
    if (v == null || String(v).trim() === "") continue;
    switch (classifyAmount(v)) {
      case "id":
        id++;
        break;
      case "en":
        en++;
        break;
      case "either":
        either++;
        break;
      case "plain":
        plain++;
        break;
    }
  }
  if (id > 0 || en > 0) return id >= en ? "id" : "en";
  if (either > 0) return "ambiguous";
  // plain numbers read the same in both formats
  return plain > 0 ? "en" : "none";
};

/**
 * true if a text column holds amounts: at least 95% of the sample reads as
 * a number and at least a fifth uses a separator. Codes such as account
 * numbers ("2081000000", "0012") have no separator and are left alone.
 */
export const looksLikeAmounts = (values: string[]): boolean => {
  const vals = values.filter((v) => v != null && String(v).trim() !== "");
  if (vals.length < 5) return false;
  let valid = 0;
  let separated = 0;
  for (const v of vals) {
    const c = classifyAmount(v);
    if (c === "invalid") continue;
    if (c === "plain" && /^0\d/.test(core(v))) continue; // leading zero: a code
    valid++;
    if (c !== "plain") separated++;
  }
  return valid >= 0.95 * vals.length && separated >= 0.2 * vals.length;
};
