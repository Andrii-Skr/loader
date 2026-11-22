//! Discard a tiny false-positive region only after rereading its whole financial cell.

use crate::{
    OcrLine, OcrPage,
    geometry::rectify,
    model::Models,
    native_cells::{money, printed_count, quantity, row_amount_matches},
    rules::joined_number_parts,
};
use image::RgbImage;

#[derive(Clone, Copy)]
struct Cell<'a> {
    index: usize,
    line: &'a OcrLine,
    left: f32,
    top: f32,
    right: f32,
    bottom: f32,
}
impl Cell<'_> {
    fn x(self) -> f32 {
        (self.left + self.right) / 2.0
    }
    fn y(self) -> f32 {
        (self.top + self.bottom) / 2.0
    }
    fn height(self) -> f32 {
        self.bottom - self.top
    }
    fn width(self) -> f32 {
        self.right - self.left
    }
}
struct Retry {
    index: usize,
    amount: String,
    quads: [[[f32; 2]; 4]; 2],
}

fn cells(page: &OcrPage) -> Vec<Cell<'_>> {
    page.lines
        .iter()
        .enumerate()
        .filter_map(|(index, line)| {
            let q = line.quad;
            if q.iter().flatten().any(|v| !v.is_finite() || *v < 0.0)
                || (q[1][1] - q[0][1]).abs() > (q[1][0] - q[0][0]).abs() * 0.15
            {
                return None;
            }
            let left = q.iter().map(|p| p[0]).fold(f32::INFINITY, f32::min);
            let right = q.iter().map(|p| p[0]).fold(0.0_f32, f32::max);
            let top = q.iter().map(|p| p[1]).fold(f32::INFINITY, f32::min);
            let bottom = q.iter().map(|p| p[1]).fold(0.0_f32, f32::max);
            (right > left + 2.0 && bottom > top + 2.0).then_some(Cell {
                index,
                line,
                left,
                top,
                right,
                bottom,
            })
        })
        .collect()
}
fn unique<T>(mut values: impl Iterator<Item = T>) -> Option<T> {
    let first = values.next()?;
    values.next().is_none().then_some(first)
}
fn same_row(a: Cell<'_>, b: Cell<'_>) -> bool {
    (a.y() - b.y()).abs() <= 0.30 * a.height().max(b.height())
}
fn overlap(a: Cell<'_>, b: Cell<'_>) -> bool {
    a.bottom.min(b.bottom) - a.top.max(b.top) >= 0.5 * a.height().min(b.height())
}
fn label(cell: Cell<'_>) -> String {
    cell.line.text.trim().to_lowercase()
}
fn weak_speck(cell: Cell<'_>) -> bool {
    cell.line.confidence.is_finite()
        && cell.line.confidence < 0.25
        && (1..=2).contains(&cell.line.text.trim().len())
        && cell.line.text.trim().bytes().all(|b| b.is_ascii_digit())
}

fn vertical_rule(
    source: &RgbImage,
    start: f32,
    end: f32,
    top: f32,
    bottom: f32,
) -> Option<(u32, u32)> {
    let (start, end, top, bottom) = (
        start.ceil() as u32,
        end.floor() as u32,
        top.ceil() as u32,
        bottom.floor() as u32,
    );
    if end <= start || bottom <= top || end > source.width() || bottom > source.height() {
        return None;
    }
    let is_dark = |x, y| {
        source
            .get_pixel(x, y)
            .0
            .into_iter()
            .map(u32::from)
            .sum::<u32>()
            < 510
    };
    let hits = (start..end)
        .filter(|&x| {
            (top..bottom).filter(|&y| is_dark(x, y)).count() * 100 >= (bottom - top) as usize * 65
        })
        .collect::<Vec<_>>();
    let (&first, &last) = (hits.first()?, hits.last()?);
    (last - first + 1 == hits.len() as u32 && last - first <= ((bottom - top) / 7).max(3))
        .then_some((first, last))
}

fn observed_quantity(text: &str) -> Option<i128> {
    quantity(text)
        .or_else(|| {
            let (count, unit) = joined_number_parts(text)?;
            (unit.chars().count() <= 8)
                .then(|| quantity(count))
                .flatten()
        })
        .or_else(|| {
            let mut parts = text.split_whitespace();
            let value = quantity(parts.next()?)?;
            let unit = parts.next()?;
            (parts.next().is_none() && unit.chars().all(char::is_alphabetic)).then_some(value)
        })
}

fn plan(source: &RgbImage, page: &OcrPage) -> Vec<Retry> {
    let all = cells(page);
    let Some(amount_header) = unique(
        all.iter()
            .copied()
            .filter(|&c| label(c) == "сумма" && c.line.confidence >= 0.60),
    ) else {
        return vec![];
    };
    let Some(price_header) = unique(all.iter().copied().filter(|&c| {
        label(c) == "цена"
            && c.line.confidence >= 0.60
            && c.right < amount_header.left
            && overlap(c, amount_header)
    })) else {
        return vec![];
    };
    let Some(count_header) = unique(all.iter().copied().filter(|&c| {
        matches!(label(c).as_str(), "количество" | "кол-во")
            && c.right < price_header.left
            && overlap(c, price_header)
    })) else {
        return vec![];
    };
    let Some(_description) = unique(all.iter().copied().filter(|&c| {
        let l = label(c);
        (l == "товар" || l.starts_with("товары") || l.starts_with("наименование"))
            && c.right < count_header.left
            && overlap(c, count_header)
    })) else {
        return vec![];
    };
    let Some((printed_rows, count_y)) = unique(
        all.iter()
            .copied()
            .filter_map(|c| printed_count(&label(c)).map(|n| (n as usize, c.y()))),
    ) else {
        return vec![];
    };
    if !(1..=40).contains(&printed_rows) {
        return vec![];
    }
    let Some(footer) = unique(all.iter().copied().filter(|&c| {
        label(c) == "итого:"
            && c.y() > amount_header.y() + amount_header.height()
            && c.y() < count_y
    })) else {
        return vec![];
    };
    let top = price_header.top.max(amount_header.top);
    let bottom = price_header.bottom.min(amount_header.bottom);
    let Some((_, left)) =
        vertical_rule(source, price_header.right, amount_header.left, top, bottom)
    else {
        return vec![];
    };
    let Some((right, _)) = vertical_rule(
        source,
        amount_header.right,
        amount_header.right + 2.0 * amount_header.height(),
        top,
        bottom,
    ) else {
        return vec![];
    };
    if right <= left + 12 {
        return vec![];
    }
    let left = (left + 2) as f32;
    let right = right.saturating_sub(2) as f32;
    let in_column = |c: Cell<'_>| c.x() > left && c.x() < right;
    let Some(subtotal) = unique(all.iter().copied().filter_map(|c| {
        (in_column(c) && same_row(c, footer))
            .then(|| money(&c.line.text, false))
            .flatten()
    })) else {
        return vec![];
    };
    let amounts = all
        .iter()
        .copied()
        .filter(|&c| {
            in_column(c)
                && c.y() > amount_header.y() + 0.6 * amount_header.height()
                && c.y() < footer.y() - 0.5 * footer.height()
                && c.line.confidence >= 0.70
        })
        .filter_map(|c| money(&c.line.text, false).map(|value| (c, value)))
        .collect::<Vec<_>>();
    if amounts.len() != printed_rows
        || amounts.iter().map(|(_, value)| *value).sum::<i128>() != subtotal
    {
        return vec![];
    }
    let mut retries = Vec::new();
    for weak in all
        .iter()
        .copied()
        .filter(|&c| weak_speck(c) && in_column(c))
    {
        let Some(&(amount, value)) = unique(amounts.iter().filter(|(amount, _)| {
            amount.line.confidence >= 0.85
                && weak.right <= amount.left
                && amount.left - weak.right <= 0.35 * amount.height()
                && weak.height() <= 0.60 * amount.height()
                && weak.width() <= 0.35 * amount.width()
                && same_row(weak, *amount)
        })) else {
            continue;
        };
        if all.iter().copied().any(|c| {
            c.index != weak.index && c.index != amount.index && in_column(c) && same_row(c, amount)
        }) {
            continue;
        }
        let Some(price) = unique(all.iter().copied().filter_map(|c| {
            (c.x() > count_header.right
                && c.x() < left
                && same_row(c, amount)
                && c.line.confidence >= 0.70)
                .then(|| money(&c.line.text, false))
                .flatten()
        })) else {
            continue;
        };
        let Some(count) = unique(all.iter().copied().filter_map(|c| {
            (c.x() > count_header.left
                && c.x() < price_header.left
                && same_row(c, amount)
                && c.line.confidence >= 0.70)
                .then(|| observed_quantity(&c.line.text))
                .flatten()
        })) else {
            continue;
        };
        if !row_amount_matches(count, price, value) {
            continue;
        }
        let quads = [0.05_f32, 0.10].map(|ratio| {
            // Both views must retain the entire suspect region, including subpixels.
            let available = (weak.top - amount.top)
                .min(amount.bottom - weak.bottom)
                .floor();
            let inset = (amount.height() * ratio).ceil().min(available);
            let top = amount.top + inset;
            let bottom = amount.bottom - inset;
            [[left, top], [right, top], [right, bottom], [left, bottom]]
        });
        if quads[0] == quads[1]
            || quads.iter().any(|q| {
                q[0][1] > weak.top
                    || q[2][1] < weak.bottom
                    || q[0][0] > weak.left
                    || q[1][0] < weak.right
                    || q[1][0] < amount.right - 0.2 * amount.height()
                    || q[2][1] - q[0][1] < 12.0
            })
        {
            continue;
        }
        retries.push(Retry {
            index: weak.index,
            amount: amount.line.text.clone(),
            quads,
        });
        if retries.len() == 2 {
            break;
        }
    }
    retries
}

fn confirmed(existing: &str, readings: &[(bool, String, f32)]) -> bool {
    let Some(expected) = money(existing, false) else {
        return false;
    };
    readings.len() == 4
        && [false, true]
            .into_iter()
            .all(|role| readings.iter().filter(|r| r.0 == role).count() == 2)
        && readings.iter().all(|(_, text, score)| {
            score.is_finite()
                && *score >= 0.90
                && money(text, false) == Some(expected)
                && text
                    .bytes()
                    .filter(u8::is_ascii_digit)
                    .eq(existing.bytes().filter(u8::is_ascii_digit))
        })
}

pub(crate) fn remove_confirmed_cell_noise(
    models: &mut Models,
    source: &RgbImage,
    page: &mut OcrPage,
) {
    let mut remove = Vec::new();
    for retry in plan(source, page) {
        let mut readings = Vec::new();
        for quad in retry.quads {
            let Some(crop) = rectify(source, quad) else {
                break;
            };
            for alternate in [false, true] {
                let result = if alternate {
                    models.recognize_header_line(&crop)
                } else {
                    models.recognize_line(&crop)
                };
                let Ok((text, confidence)) = result else {
                    continue;
                };
                readings.push((alternate, text, confidence));
            }
        }
        if confirmed(&retry.amount, &readings) {
            remove.push(retry.index);
        }
    }
    if remove.is_empty() {
        return;
    }
    remove.sort_unstable();
    remove.dedup();
    for i in remove.into_iter().rev() {
        page.lines.remove(i);
    }
    page.text = page
        .lines
        .iter()
        .map(|l| l.text.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    // Keep all original warnings/review evidence, including low_confidence_text.
}

#[cfg(test)]
mod tests {
    use super::*;
    fn line(text: &str, confidence: f32, x: f32, y: f32, w: f32, h: f32) -> OcrLine {
        OcrLine {
            text: text.into(),
            confidence,
            quad: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]],
        }
    }
    #[test]
    fn a_low_score_alone_cannot_delete_a_sign_percent_or_complete_amount() {
        for text in ["-", "+", "−", "%", "0.00", "1,00", "3%"] {
            let l = line(text, 0.10, 0.0, 0.0, 20.0, 20.0);
            let page = OcrPage {
                page_number: 1,
                width: 100,
                height: 100,
                text: String::new(),
                warnings: vec![],
                lines: vec![l],
            };
            assert!(!weak_speck(cells(&page)[0]));
        }
    }
    #[test]
    fn whole_cell_disagreement_or_a_real_leading_digit_prevents_removal() {
        let expected = "2300,00";
        let mut reads: Vec<_> = (0..4)
            .map(|i| (i % 2 == 1, "2300,00".into(), 0.95))
            .collect();
        assert!(confirmed(expected, &reads));
        // A real leading zero has equal numeric value but is still printed evidence.
        assert_eq!(money("02300,00", false), money(expected, false));
        for r in &mut reads {
            r.1 = "02300,00".into();
        }
        assert!(!confirmed(expected, &reads));
        for r in &mut reads {
            r.1 = "2300,00".into();
        }
        reads[3].1 = "12300,00".into();
        assert!(!confirmed(expected, &reads));
        reads[3].1 = "2300,00".into();
        reads[0].2 = 0.89;
        assert!(!confirmed(expected, &reads));
        assert!(!confirmed(expected, &reads[..2]));
    }
    #[test]
    fn requires_physical_columns_printed_count_total_and_observed_row_arithmetic() {
        let mut source = RgbImage::from_pixel(1000, 400, image::Rgb([255; 3]));
        for x in [650, 850] {
            for y in 40..205 {
                source.put_pixel(x, y, image::Rgb([0; 3]));
            }
        }
        let mut page = OcrPage {
            page_number: 1,
            width: 1000,
            height: 400,
            text: String::new(),
            warnings: vec!["low_confidence_text".into()],
            lines: vec![
                line("Товар", 0.95, 20.0, 50.0, 240.0, 40.0),
                line("Количество", 0.95, 300.0, 50.0, 100.0, 40.0),
                line("Цена", 0.95, 500.0, 50.0, 80.0, 40.0),
                line("Сумма", 0.95, 720.0, 50.0, 100.0, 40.0),
                line("3шт", 0.95, 320.0, 140.0, 60.0, 50.0),
                line("10,00", 0.95, 520.0, 140.0, 90.0, 50.0),
                line("8", 0.10, 700.0, 148.0, 18.0, 22.0),
                line("30,00", 0.95, 720.0, 140.0, 100.0, 50.0),
                line("Итого:", 0.95, 500.0, 230.0, 100.0, 40.0),
                line("30,00", 0.95, 740.0, 230.0, 80.0, 40.0),
                line("Всего наименований 1", 0.95, 20.0, 300.0, 350.0, 40.0),
            ],
        };
        assert_eq!(plan(&source, &page).len(), 1);
        // A fractional top must never be rounded away from either confirmation view.
        page.lines[6].quad[0][1] = 144.75;
        page.lines[6].quad[1][1] = 144.75;
        let retries = plan(&source, &page);
        assert_eq!(retries.len(), 1);
        assert!(retries[0].quads.iter().all(|q| q[0][1] <= 144.75));
        // Two identical tight views are not independent crop confirmations.
        page.lines[6].quad[0][1] = 141.0;
        page.lines[6].quad[1][1] = 141.0;
        assert!(plan(&source, &page).is_empty());
        page.lines[6].quad[0][1] = 148.0;
        page.lines[6].quad[1][1] = 148.0;
        page.lines[5].text = "11,00".into();
        assert!(plan(&source, &page).is_empty());
        page.lines[5].text = "10,00".into();
        page.lines[9].text = "40,00".into();
        assert!(plan(&source, &page).is_empty());
    }
}
