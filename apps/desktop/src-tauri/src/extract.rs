//! F-05 field extraction: dates, amounts and document type from OCR / PDF text,
//! using regex and keyword scoring only (no ML, no network). Pure functions.

use std::sync::LazyLock;

use chrono::{Datelike, NaiveDate};
use regex::Regex;

use crate::models::{DocType, Money};

#[derive(Debug, Clone, PartialEq)]
pub struct Fields {
    pub doc_type: DocType,
    pub doc_date: Option<NaiveDate>,
    pub amount: Option<Money>,
}

const MONTHS: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

fn re(p: &str) -> Regex {
    Regex::new(p).expect("static regex is valid")
}

static ISO: LazyLock<Regex> = LazyLock::new(|| re(r"\b((?:19|20)\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b"));
static NUMERIC: LazyLock<Regex> = LazyLock::new(|| re(r"\b(\d{1,2})[/.-](\d{1,2})[/.-]((?:19|20)\d{2}|\d{2})\b"));
static MONTH_FIRST: LazyLock<Regex> = LazyLock::new(|| {
    re(r"(?i)\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+((?:19|20)\d{2})\b")
});
static DAY_FIRST: LazyLock<Regex> = LazyLock::new(|| {
    re(r"(?i)\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?,?\s+((?:19|20)\d{2})\b")
});
static MONEY_SYMBOL: LazyLock<Regex> = LazyLock::new(|| {
    re(r"(?i)(?:\b(USD|EUR|GBP|CAD|AUD|INR|CHF|JPY)\s?|([$€£₹]))\s?(-?)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{2}))?\b")
});
static MONEY_BARE: LazyLock<Regex> = LazyLock::new(|| re(r"\b(\d{1,3}(?:,\d{3})+|\d+)\.(\d{2})\b"));

/// A candidate value and how much its surroundings suggest it's "the" one.
struct Scored<T> {
    value: T,
    score: i32,
    pos: usize,
}

fn line_of(text: &str, pos: usize) -> String {
    let start = text[..pos].rfind('\n').map_or(0, |i| i + 1);
    let end = text[pos..].find('\n').map_or(text.len(), |i| pos + i);
    text[start..end].to_ascii_lowercase()
}

fn month_index(name: &str) -> Option<u32> {
    let n = name.to_ascii_lowercase();
    MONTHS.iter().position(|m| n.starts_with(m)).map(|i| i as u32 + 1)
}

fn date_score(line: &str) -> i32 {
    let mut s = 0;
    for k in ["statement date", "invoice date", "date of service", "service date", "bill date", "issued", "date:"] {
        if line.contains(k) {
            s += 4;
        }
    }
    if line.contains("date") {
        s += 1;
    }
    if line.contains("due") || line.contains("expires") || line.contains("exp.") {
        s -= 2;
    }
    if line.contains("birth") || line.contains("dob") {
        s -= 6;
    }
    s
}

/// Best document date in `text`. `today` bounds plausibility (no far-future dates).
pub fn find_date(text: &str, today: NaiveDate) -> Option<NaiveDate> {
    let mut found: Vec<Scored<NaiveDate>> = Vec::new();
    let max = today.with_year(today.year() + 1).unwrap_or(today);
    let min = NaiveDate::from_ymd_opt(1990, 1, 1)?;
    let mut push = |d: Option<NaiveDate>, pos: usize| {
        if let Some(d) = d.filter(|d| *d >= min && *d <= max) {
            found.push(Scored { value: d, score: date_score(&line_of(text, pos)), pos });
        }
    };
    let num = |s: &str| s.parse::<u32>().ok();
    for c in ISO.captures_iter(text) {
        let (Some(y), Some(m), Some(d)) = (c.get(1), c.get(2), c.get(3)) else { continue };
        push(NaiveDate::from_ymd_opt(y.as_str().parse().ok().unwrap_or(0), num(m.as_str()).unwrap_or(0), num(d.as_str()).unwrap_or(0)), y.start());
    }
    for c in NUMERIC.captures_iter(text) {
        let (Some(a), Some(b), Some(y)) = (c.get(1), c.get(2), c.get(3)) else { continue };
        let (a, b) = (num(a.as_str()).unwrap_or(0), num(b.as_str()).unwrap_or(0));
        let mut year: i32 = y.as_str().parse().unwrap_or(0);
        if year < 100 {
            year += 2000;
        }
        // US order by default; day-first when the first number can't be a month.
        let (m, d) = if a > 12 { (b, a) } else { (a, b) };
        push(NaiveDate::from_ymd_opt(year, m, d), c.get(0).map_or(0, |x| x.start()));
    }
    for c in MONTH_FIRST.captures_iter(text) {
        let (Some(mo), Some(d), Some(y)) = (c.get(1), c.get(2), c.get(3)) else { continue };
        push(
            month_index(mo.as_str()).and_then(|m| NaiveDate::from_ymd_opt(y.as_str().parse().ok()?, m, num(d.as_str())?)),
            mo.start(),
        );
    }
    for c in DAY_FIRST.captures_iter(text) {
        let (Some(d), Some(mo), Some(y)) = (c.get(1), c.get(2), c.get(3)) else { continue };
        push(
            month_index(mo.as_str()).and_then(|m| NaiveDate::from_ymd_opt(y.as_str().parse().ok()?, m, num(d.as_str())?)),
            d.start(),
        );
    }
    found.sort_by(|a, b| b.score.cmp(&a.score).then(a.pos.cmp(&b.pos)));
    found.first().map(|s| s.value)
}

fn amount_score(line: &str) -> i32 {
    let mut s = 0;
    for k in ["amount due", "total due", "balance due", "please pay", "total amount", "amount owed", "patient responsibility", "you owe", "grand total"] {
        if line.contains(k) {
            s += 6;
        }
    }
    if line.contains("total") && !line.contains("subtotal") {
        s += 3;
    }
    if line.contains("balance") {
        s += 2;
    }
    if line.contains("subtotal") || line.contains("tax") || line.contains("discount") || line.contains("paid") {
        s -= 2;
    }
    s
}

fn to_minor(whole: &str, frac: Option<&str>) -> Option<i64> {
    let w: i64 = whole.replace(',', "").parse().ok()?;
    let f: i64 = frac.map_or(Some(0), |f| f.parse().ok())?;
    w.checked_mul(100)?.checked_add(f)
}

fn currency_code(code: Option<&str>, symbol: Option<&str>) -> [u8; 3] {
    let c = match (code, symbol) {
        (Some(c), _) => c.to_ascii_uppercase(),
        (None, Some("€")) => "EUR".into(),
        (None, Some("£")) => "GBP".into(),
        (None, Some("₹")) => "INR".into(),
        _ => "USD".into(), // "$" is ambiguous; USD is the documented default
    };
    let b = c.as_bytes();
    [b.first().copied().unwrap_or(b'U'), b.get(1).copied().unwrap_or(b'S'), b.get(2).copied().unwrap_or(b'D')]
}

/// The amount the document is "about": the one next to "amount due"/"total",
/// else the largest. Bare numbers (no currency) only count on such lines.
pub fn find_amount(text: &str) -> Option<Money> {
    let mut found: Vec<Scored<Money>> = Vec::new();
    let mut seen_pos = Vec::new();
    for c in MONEY_SYMBOL.captures_iter(text) {
        let (Some(all), Some(whole)) = (c.get(0), c.get(4)) else { continue };
        if c.get(3).is_some_and(|m| !m.as_str().is_empty()) {
            continue; // negative amounts are credits/refunds
        }
        let Some(minor) = to_minor(whole.as_str(), c.get(5).map(|m| m.as_str())) else { continue };
        let currency = currency_code(c.get(1).map(|m| m.as_str()), c.get(2).map(|m| m.as_str()));
        seen_pos.push(whole.start());
        found.push(Scored { value: Money { minor, currency }, score: amount_score(&line_of(text, all.start())) + 1, pos: all.start() });
    }
    for c in MONEY_BARE.captures_iter(text) {
        let (Some(all), Some(whole)) = (c.get(0), c.get(1)) else { continue };
        if seen_pos.contains(&whole.start()) {
            continue;
        }
        let line = line_of(text, all.start());
        let score = amount_score(&line);
        if score < 3 {
            continue;
        }
        let Some(minor) = to_minor(whole.as_str(), c.get(2).map(|m| m.as_str())) else { continue };
        found.push(Scored { value: Money { minor, currency: *b"USD" }, score, pos: all.start() });
    }
    found.sort_by(|a, b| b.score.cmp(&a.score).then(b.value.minor.cmp(&a.value.minor)).then(a.pos.cmp(&b.pos)));
    found.into_iter().next().map(|s| s.value).filter(|m| m.minor > 0)
}

/// Keyword evidence per type. Whole-phrase matches on lowercased text.
const KEYWORDS: &[(DocType, &[(&str, i32)])] = &[
    (DocType::MedicalBill, &[("patient", 2), ("provider", 1), ("hospital", 2), ("clinic", 2), ("diagnosis", 2), ("cpt", 2), ("copay", 3), ("medical", 2), ("physician", 2), ("explanation of benefits", 2), ("date of service", 2), ("pharmacy", 2), ("dental", 2), ("insurance adjustment", 2)]),
    (DocType::UtilityBill, &[("kwh", 3), ("electric", 2), ("water", 1), ("gas service", 2), ("utility", 2), ("meter", 2), ("usage", 1), ("energy", 1), ("internet service", 2), ("broadband", 2)]),
    (DocType::Invoice, &[("invoice", 3), ("bill to", 2), ("invoice #", 2), ("invoice number", 2), ("due date", 1), ("net 30", 2), ("remit to", 2), ("qty", 1)]),
    (DocType::Receipt, &[("receipt", 3), ("subtotal", 1), ("cashier", 2), ("change due", 2), ("thank you for shopping", 3), ("visa ****", 1), ("store #", 2), ("transaction", 1)]),
    (DocType::BankStatement, &[("statement period", 3), ("opening balance", 3), ("closing balance", 3), ("beginning balance", 3), ("ending balance", 3), ("account number", 1), ("deposits", 1), ("withdrawals", 2)]),
    (DocType::TaxForm, &[("w-2", 4), ("1099", 4), ("irs", 2), ("form 1040", 4), ("tax year", 3), ("taxpayer", 2), ("employer identification", 2), ("hmrc", 3)]),
    (DocType::Insurance, &[("policy number", 3), ("premium", 2), ("coverage", 2), ("insured", 2), ("deductible", 1), ("policyholder", 3), ("declarations page", 3)]),
    (DocType::IdDocument, &[("passport", 4), ("driver license", 4), ("driver's license", 4), ("date of birth", 2), ("nationality", 2), ("identity card", 4)]),
    (DocType::Contract, &[("agreement", 2), ("hereby", 2), ("party", 1), ("parties", 2), ("terms and conditions", 2), ("signature", 1), ("witnesseth", 3), ("lease", 2)]),
    (DocType::Letter, &[("dear ", 2), ("sincerely", 3), ("regards", 1), ("yours truly", 3)]),
];

pub fn classify(text: &str) -> DocType {
    let t = text.to_lowercase();
    let mut best = (DocType::Unknown, 0);
    for (ty, words) in KEYWORDS {
        let score: i32 = words.iter().filter(|(w, _)| t.contains(w)).map(|(_, s)| s).sum();
        if score > best.1 {
            best = (*ty, score);
        }
    }
    if best.1 >= 3 { best.0 } else { DocType::Unknown }
}

pub fn extract(text: &str, today: NaiveDate) -> Fields {
    let doc_type = classify(text);
    // IDs and contracts have no "amount"; a number on them is noise.
    let amount = match doc_type {
        DocType::IdDocument | DocType::Contract | DocType::Letter => None,
        _ => find_amount(text),
    };
    Fields { doc_type, doc_date: find_date(text, today), amount }
}

/// `2026-04-15_Medical_Bill_USD150.00.pdf`. `ext` without the dot, lowercased.
pub fn file_name(f: &Fields, ext: &str) -> Option<String> {
    let date = f.doc_date?;
    let mut name = format!("{}_{}", date.format("%Y-%m-%d"), f.doc_type.file_label());
    if let Some(m) = f.amount {
        name.push_str(&format!("_{}{}.{:02}", m.currency_str(), m.minor / 100, m.minor % 100));
    }
    Some(format!("{name}.{ext}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn today() -> NaiveDate {
        NaiveDate::from_ymd_opt(2026, 12, 15).unwrap_or_default()
    }
    fn d(y: i32, m: u32, day: u32) -> Option<NaiveDate> {
        NaiveDate::from_ymd_opt(y, m, day)
    }

    const MEDICAL: &str = "RIVERSIDE MEDICAL CLINIC\nPatient: Jane Doe   DOB: 03/02/1988\nStatement Date: April 15, 2026\nDate of Service 04/02/2026\nCPT 99213 Office visit  $210.00\nInsurance adjustment -$60.00\nPatient Responsibility: $150.00\nPayment due by 05/15/2026\n";

    #[test]
    fn medical_bill() {
        let f = extract(MEDICAL, today());
        assert_eq!(f.doc_type, DocType::MedicalBill);
        assert_eq!(f.doc_date, d(2026, 4, 15));
        assert_eq!(f.amount, Some(Money { minor: 15000, currency: *b"USD" }));
        assert_eq!(file_name(&f, "pdf").as_deref(), Some("2026-04-15_Medical_Bill_USD150.00.pdf"));
    }

    #[test]
    fn utility_bill_euro_day_first() {
        let t = "Stadtwerke Energy\nBill date: 3 Feb 2026\nElectric usage 412 kWh\nMeter 88123\nTotal amount €1.234,00 is not parsed but EUR 98.40\nAmount due EUR 98.40";
        let f = extract(t, today());
        assert_eq!(f.doc_type, DocType::UtilityBill);
        assert_eq!(f.doc_date, d(2026, 2, 3));
        assert_eq!(f.amount, Some(Money { minor: 9840, currency: *b"EUR" }));
    }

    #[test]
    fn receipt_total_beats_subtotal_and_items() {
        let t = "CORNER GROCERY  Store #42\n2026-11-30 18:22\nMilk 3.49\nBread 4.99\nSubtotal 8.48\nTax 0.70\nTOTAL 9.18\nCashier: Sam\nThank you for shopping";
        let f = extract(t, today());
        assert_eq!(f.doc_type, DocType::Receipt);
        assert_eq!(f.doc_date, d(2026, 11, 30));
        assert_eq!(f.amount, Some(Money { minor: 918, currency: *b"USD" }));
    }

    #[test]
    fn thousands_and_largest_fallback() {
        assert_eq!(find_amount("fee $12.00 and $1,250.50"), Some(Money { minor: 125050, currency: *b"USD" }));
        assert_eq!(find_amount("no money here 12.00"), None);
        assert_eq!(find_amount("£40"), Some(Money { minor: 4000, currency: *b"GBP" }));
    }

    #[test]
    fn birth_dates_and_future_dates_lose() {
        assert_eq!(find_date("DOB 01/02/1980\nissued 2025-06-01", today()), d(2025, 6, 1));
        assert_eq!(find_date("valid until 2099-01-01", today()), None);
        assert_eq!(find_date("31/12/2025", today()), d(2025, 12, 31)); // day-first when unambiguous
        assert_eq!(find_date("nothing", today()), None);
    }

    #[test]
    fn unknown_needs_evidence() {
        assert_eq!(classify("hello world"), DocType::Unknown);
        assert_eq!(classify("Form W-2 Wage and Tax Statement, tax year 2025"), DocType::TaxForm);
        assert!(file_name(&Fields { doc_type: DocType::Unknown, doc_date: None, amount: None }, "png").is_none());
    }
}
