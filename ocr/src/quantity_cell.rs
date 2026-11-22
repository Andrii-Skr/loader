//! Read an absent quantity from its closed physical grid cell, never from arithmetic.

use image::RgbImage;

use crate::{
    OcrLine, OcrPage,
    model::Models,
    native_cells::{money, printed_count, quantity, row_amount_matches},
    native_crop::{CellReading, read_ink_cell, solid_rules as grid},
};

#[derive(Clone, Copy)]
struct BoxLine<'a> {
    index: usize,
    line: &'a OcrLine,
    b: [f32; 4],
}
impl BoxLine<'_> {
    fn x(self) -> f32 {
        (self.b[0] + self.b[2]) / 2.0
    }
    fn y(self) -> f32 {
        (self.b[1] + self.b[3]) / 2.0
    }
    fn h(self) -> f32 {
        self.b[3] - self.b[1]
    }
    fn text(self) -> String {
        self.line.text.trim().to_lowercase()
    }
}
struct Retry {
    bounds: [[u32; 4]; 2],
    before: usize,
    price: i128,
    amount: i128,
}
fn one<T>(mut values: impl Iterator<Item = T>) -> Option<T> {
    let first = values.next()?;
    values.next().is_none().then_some(first)
}
fn boxes(page: &OcrPage) -> Vec<BoxLine<'_>> {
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
            let b = [
                q.iter().map(|p| p[0]).fold(f32::INFINITY, f32::min),
                q.iter().map(|p| p[1]).fold(f32::INFINITY, f32::min),
                q.iter().map(|p| p[0]).fold(0.0, f32::max),
                q.iter().map(|p| p[1]).fold(0.0, f32::max),
            ];
            (b[2] > b[0] + 2.0 && b[3] > b[1] + 2.0).then_some(BoxLine { index, line, b })
        })
        .collect()
}
fn row(a: BoxLine<'_>, b: BoxLine<'_>) -> bool {
    (a.y() - b.y()).abs() <= 0.35 * a.h().max(b.h())
}
fn occupied(c: BoxLine<'_>, left: f32, right: f32, top: f32, bottom: f32) -> bool {
    let width = (c.b[2].min(right) - c.b[0].max(left)).max(0.0);
    let height = (c.b[3].min(bottom) - c.b[1].max(top)).max(0.0);
    height > 0.35 * c.h().min(bottom - top)
        && width > 0.0
        && (c.line.text.chars().any(|c| c.is_ascii_digit())
            || width > 0.25 * (c.b[2] - c.b[0]).min(right - left))
}
fn plan(source: &RgbImage, page: &OcrPage) -> Vec<Retry> {
    let all = boxes(page);
    let Some(q) = one(all.iter().copied().filter(|c| {
        matches!(c.text().as_str(), "кол-во" | "количество") && c.line.confidence >= 0.85
    })) else {
        return vec![];
    };
    let Some(unit) = one(all
        .iter()
        .copied()
        .filter(|c| matches!(c.text().as_str(), "ед." | "ед") && c.b[0] > q.b[2] && row(*c, q)))
    else {
        return vec![];
    };
    let Some(price) = one(all
        .iter()
        .copied()
        .filter(|c| c.text() == "цена" && c.b[0] > unit.b[2] && row(*c, q)))
    else {
        return vec![];
    };
    let Some(amount) = one(all
        .iter()
        .copied()
        .filter(|c| c.text() == "сумма" && c.b[0] > price.b[2] && row(*c, q)))
    else {
        return vec![];
    };
    let Some(desc) = one(all.iter().copied().filter(|c| {
        matches!(c.text().as_str(), "товар" | "товары" | "наименование")
            && c.b[2] < q.b[0]
            && row(*c, q)
    })) else {
        return vec![];
    };
    let Some((count, count_y)) = one(all
        .iter()
        .copied()
        .filter_map(|c| printed_count(&c.text()).map(|n| (n as usize, c.y()))))
    else {
        return vec![];
    };
    if !(1..=40).contains(&count) {
        return vec![];
    }
    let Some(footer) = one(all
        .iter()
        .copied()
        .filter(|c| c.text() == "итого:" && c.y() > q.y() + q.h() && c.y() < count_y))
    else {
        return vec![];
    };
    let top = q.b[1].ceil() as u32 + 2;
    let bottom = q.b[3].floor() as u32 - 2;
    let Some((_, left)) = one(grid(
        source,
        false,
        desc.b[2].ceil() as u32,
        q.b[0].floor() as u32,
        top,
        bottom,
    )
    .into_iter()) else {
        return vec![];
    };
    let Some((right, _)) = one(grid(
        source,
        false,
        q.b[2].ceil() as u32,
        unit.b[0].floor() as u32,
        top,
        bottom,
    )
    .into_iter()) else {
        return vec![];
    };
    if right <= left + 20 {
        return vec![];
    }
    let horizontal = grid(
        source,
        true,
        q.y().ceil() as u32,
        footer.b[1].floor() as u32,
        left + 3,
        right - 3,
    );
    if horizontal.len() != count + 1 || horizontal.iter().any(|&(a, b)| b - a > 6) {
        return vec![];
    }
    let Some(subtotal) = one(all.iter().copied().filter_map(|c| {
        (c.x() > amount.b[0] && row(c, footer))
            .then(|| money(&c.line.text, false))
            .flatten()
    })) else {
        return vec![];
    };
    let mut totals = 0;
    let mut retries = Vec::new();
    for (n, pair) in horizontal.windows(2).enumerate() {
        let y0 = pair[0].1 + 2;
        let y1 = pair[1].0.saturating_sub(2);
        if y1 <= y0 + 12 {
            return vec![];
        }
        let inside = |c: BoxLine<'_>| c.y() > y0 as f32 && c.y() < (y1 as f32);
        let Some(ordinal) = one(all.iter().copied().filter(|c| {
            c.b[2] < desc.b[0] && inside(*c) && c.line.text.trim() == (n + 1).to_string()
        })) else {
            return vec![];
        };
        let _ = ordinal;
        let Some(p) = one(all.iter().copied().filter_map(|c| {
            (inside(c) && c.x() > unit.b[2] && c.x() < amount.b[0] && c.line.confidence >= 0.70)
                .then(|| money(&c.line.text, false))
                .flatten()
        })) else {
            return vec![];
        };
        let Some(a) = one(all.iter().copied().filter_map(|c| {
            (inside(c) && c.x() > amount.b[0] && c.line.confidence >= 0.70)
                .then(|| money(&c.line.text, false))
                .flatten()
        })) else {
            return vec![];
        };
        totals += a;
        if all
            .iter()
            .copied()
            .any(|c| occupied(c, left as f32, right as f32, y0 as f32, y1 as f32))
        {
            continue;
        }
        // Header anchors alone do not prove that this body cell is closed.
        if [left, right]
            .into_iter()
            .any(|x| grid(source, false, x, x + 1, y0, y1) != vec![(x, x)])
        {
            continue;
        }
        let Some(before) = all
            .iter()
            .copied()
            .filter(|c| inside(*c) && c.b[0] > right as f32)
            .map(|c| c.index)
            .min()
        else {
            continue;
        };
        retries.push(Retry {
            bounds: [
                [left + 2, y0, right - 2, y1],
                [left + 4, y0 + 2, right - 4, y1 - 2],
            ],
            before,
            price: p,
            amount: a,
        });
    }
    if totals != subtotal || retries.len() > 3 {
        return vec![];
    }
    retries
}
fn confirm(readings: &[CellReading], price: i128, amount: i128) -> Option<(String, f32)> {
    if readings.len() != 4
        || [false, true]
            .into_iter()
            .any(|m| readings.iter().filter(|r| r.alternate == m).count() != 2)
        || readings
            .iter()
            .any(|r| !r.confidence.is_finite() || r.confidence < 0.95)
    {
        return None;
    }
    let text = readings[0].text.trim();
    let count = quantity(text)?;
    if readings.iter().any(|r| r.text.trim() != text) || !row_amount_matches(count, price, amount) {
        return None;
    }
    Some((
        text.to_owned(),
        readings.iter().map(|r| r.confidence).fold(1.0, f32::min),
    ))
}
pub(crate) fn repair_missing_quantities(
    models: &mut Models,
    source: &RgbImage,
    page: &mut OcrPage,
) {
    let mut insertions = Vec::new();
    for retry in plan(source, page) {
        let mut readings = Vec::new();
        for bounds in retry.bounds {
            let Ok(mut r) = read_ink_cell(models, source, bounds) else {
                continue;
            };
            readings.append(&mut r);
        }
        let Some((text, confidence)) = confirm(&readings, retry.price, retry.amount) else {
            continue;
        };
        let [x0, y0, x1, y1] = retry.bounds[0];
        insertions.push((
            retry.before,
            OcrLine {
                text,
                confidence,
                quad: [
                    [x0 as f32, y0 as f32],
                    [x1 as f32, y0 as f32],
                    [x1 as f32, y1 as f32],
                    [x0 as f32, y1 as f32],
                ],
            },
        ));
    }
    if insertions.is_empty() {
        return;
    }
    insertions.sort_by_key(|(i, _)| std::cmp::Reverse(*i));
    for (i, line) in insertions {
        page.lines.insert(i, line);
    }
    page.text = page
        .lines
        .iter()
        .map(|l| l.text.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    // Preserve all prior warnings and every existing line, including unresolved units.
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn existing_numeric_or_merged_regions_block_insertion() {
        let line = |text: &str, b: [f32; 4]| OcrLine {
            text: text.into(),
            confidence: 0.9,
            quad: [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]],
        };
        let a = line("2шт", [90.0, 10.0, 130.0, 35.0]);
        assert!(occupied(
            BoxLine {
                index: 0,
                line: &a,
                b: [90.0, 10.0, 130.0, 35.0]
            },
            20.0,
            100.0,
            0.0,
            40.0
        ));
        let b = line("шт", [98.0, 10.0, 130.0, 35.0]);
        assert!(!occupied(
            BoxLine {
                index: 0,
                line: &b,
                b: [98.0, 10.0, 130.0, 35.0]
            },
            20.0,
            100.0,
            0.0,
            40.0
        ));
    }
    #[test]
    fn blank_disagreement_low_score_and_arithmetic_mismatch_are_not_evidence() {
        let mut r: Vec<_> = (0..4)
            .map(|i| CellReading {
                alternate: i % 2 == 1,
                text: "2".into(),
                confidence: 0.99,
            })
            .collect();
        assert!(confirm(&r, 1000, 2000).is_some());
        assert!(confirm(&r, 1000, 3000).is_none());
        r[1].text.clear();
        assert!(confirm(&r, 1000, 2000).is_none());
        r[1].text = "2".into();
        r[2].confidence = 0.94;
        assert!(confirm(&r, 1000, 2000).is_none());
    }
    #[test]
    fn closed_grid_plan_rejects_present_merged_ambiguous_and_broken_rows() {
        fn line(text: &str, x: f32, y: f32, width: f32, height: f32) -> OcrLine {
            OcrLine {
                text: text.into(),
                confidence: 0.98,
                quad: [
                    [x, y],
                    [x + width, y],
                    [x + width, y + height],
                    [x, y + height],
                ],
            }
        }
        let mut source = RgbImage::from_pixel(700, 400, image::Rgb([255; 3]));
        for x in [200, 320] {
            for y in 40..251 {
                source.put_pixel(x, y, image::Rgb([0; 3]));
            }
        }
        for y in [100, 150, 200, 250] {
            for x in 200..321 {
                source.put_pixel(x, y, image::Rgb([0; 3]));
            }
        }
        let mut page = OcrPage {
            page_number: 1,
            width: 700,
            height: 400,
            text: String::new(),
            warnings: vec![],
            lines: vec![
                line("Товар", 60.0, 40.0, 100.0, 40.0),
                line("Кол-во", 220.0, 40.0, 80.0, 40.0),
                line("Ед.", 340.0, 40.0, 40.0, 40.0),
                line("Цена", 430.0, 40.0, 70.0, 40.0),
                line("Сумма", 550.0, 40.0, 80.0, 40.0),
                line("Итого:", 430.0, 280.0, 70.0, 30.0),
                line("60,00", 560.0, 280.0, 70.0, 30.0),
                line("Всего наименований 3", 20.0, 340.0, 260.0, 25.0),
            ],
        };
        for n in 1..=3 {
            let y = 110.0 + (n - 1) as f32 * 50.0;
            page.lines.extend([
                line(&n.to_string(), 10.0, y, 20.0, 25.0),
                line("Предмет", 60.0, y, 110.0, 25.0),
                line("шт", 328.0, y, 35.0, 25.0),
                line("10,00", 440.0, y, 60.0, 25.0),
                line("20,00", 560.0, y, 60.0, 25.0),
            ]);
            if n != 2 {
                page.lines.push(line("2", 280.0, y, 20.0, 25.0));
            }
        }
        assert_eq!(plan(&source, &page).len(), 1);
        page.lines.push(line("2", 280.0, 160.0, 20.0, 25.0));
        assert!(plan(&source, &page).is_empty());
        page.lines.pop();
        page.lines.push(line("2шт", 310.0, 160.0, 45.0, 25.0));
        assert!(plan(&source, &page).is_empty());
        page.lines.pop();
        page.lines.push(line("2", 10.0, 160.0, 20.0, 25.0));
        assert!(plan(&source, &page).is_empty());
        page.lines.pop();
        for y in 152..198 {
            source.put_pixel(200, y, image::Rgb([255; 3]));
        }
        assert!(plan(&source, &page).is_empty());
        for y in 152..198 {
            source.put_pixel(200, y, image::Rgb([0; 3]));
        }
        for x in 200..321 {
            source.put_pixel(x, 200, image::Rgb([255; 3]));
        }
        assert!(plan(&source, &page).is_empty());
    }

    #[test]
    fn broken_or_multiple_grid_rules_are_visible_in_topology() {
        let mut image = RgbImage::from_pixel(100, 100, image::Rgb([255; 3]));
        assert!(grid(&image, true, 10, 90, 10, 90).is_empty());
        for y in [30, 60] {
            for x in 10..90 {
                image.put_pixel(x, y, image::Rgb([0; 3]));
            }
        }
        assert_eq!(grid(&image, true, 10, 90, 10, 90), vec![(30, 30), (60, 60)]);
    }
}
