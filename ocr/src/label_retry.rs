//! Reread damaged short table labels only after all numeric repairs have finished.

use image::RgbImage;

use crate::{
    OcrLine, OcrPage,
    labels::cyrillic_twin,
    model::Models,
    native_crop::{CellReading, read_ruled_cell},
};

const MAX_RETRIES: usize = 2;
const LABELS: [&str; 4] = ["Цена", "Сумма", "Кол-во", "Ед."];

pub(crate) fn repair_table_labels(models: &mut Models, source: &RgbImage, page: &mut OcrPage) {
    let retries = plan(page);
    let mut changed = false;
    for (index, target) in retries {
        let Some([left, top, right, bottom]) = bounds(&page.lines[index]) else {
            continue;
        };
        if right > source.width() || bottom > source.height() {
            continue;
        }
        // This requires a physical rule continuing beyond the source crop.
        let Ok(readings) = read_ruled_cell(models, source, [left, top, right, bottom]) else {
            continue;
        };
        let Some(confidence) = confirmed(target, &readings) else {
            continue;
        };
        page.lines[index].text = target.to_owned();
        page.lines[index].confidence = confidence;
        changed = true;
    }
    if changed {
        page.text = page
            .lines
            .iter()
            .map(|line| line.text.as_str())
            .collect::<Vec<_>>()
            .join("\n");
    }
}

fn plan(page: &OcrPage) -> Vec<(usize, &'static str)> {
    page.lines
        .iter()
        .enumerate()
        .filter_map(|(index, line)| {
            let target = suspicious_label(line)?;
            let [left, top, right, bottom] = bounds(line)?;
            let center_x = (left + right) as f32 / 2.0;
            page.lines
                .iter()
                .any(|header| {
                    let compact: String = header
                        .text
                        .to_lowercase()
                        .chars()
                        .filter(|c| !c.is_whitespace())
                        .collect();
                    if !header.confidence.is_finite()
                        || header.confidence < 0.90
                        || compact != "товары(работы,услуги)"
                    {
                        return false;
                    }
                    let Some([hx0, hy0, hx1, hy1]) = bounds(header) else {
                        return false;
                    };
                    hx1 - hx0 >= 4 * (hy1 - hy0)
                        && center_x > hx1 as f32
                        && bottom.min(hy1).saturating_sub(top.max(hy0)) * 2
                            >= (bottom - top).min(hy1 - hy0)
                })
                .then_some((index, target))
        })
        .take(MAX_RETRIES)
        .collect()
}

fn suspicious_label(line: &OcrLine) -> Option<&'static str> {
    let text = line.text.trim();
    if !line.confidence.is_finite()
        || line.confidence >= 0.85
        || !(2..=8).contains(&text.chars().count())
        || !text
            .chars()
            .all(|c| c.is_alphabetic() || matches!(c, '.' | '-'))
    {
        return None;
    }
    let lower = text.to_lowercase();
    // Case alone does not justify four extra model calls.
    if LABELS.iter().any(|label| label.to_lowercase() == lower) {
        return None;
    }
    let folded: String = text
        .chars()
        .map(cyrillic_twin)
        .flat_map(char::to_lowercase)
        .collect();
    let mut matches = LABELS
        .into_iter()
        .filter(|label| one_edit_apart(&folded, &label.to_lowercase()));
    let target = matches.next()?;
    matches.next().is_none().then_some(target)
}

fn one_edit_apart(first: &str, second: &str) -> bool {
    let first: Vec<_> = first.chars().collect();
    let second: Vec<_> = second.chars().collect();
    if first.len().abs_diff(second.len()) > 1 {
        return false;
    }
    let (mut i, mut j, mut edits) = (0, 0, 0);
    while i < first.len() && j < second.len() {
        if first[i] == second[j] {
            i += 1;
            j += 1;
            continue;
        }
        edits += 1;
        if edits > 1 {
            return false;
        }
        if first.len() >= second.len() {
            i += 1;
        }
        if second.len() >= first.len() {
            j += 1;
        }
    }
    edits + usize::from(i < first.len() || j < second.len()) <= 1
}

fn bounds(line: &OcrLine) -> Option<[u32; 4]> {
    let quad = line.quad;
    if quad.iter().flatten().any(|x| !x.is_finite() || *x < 0.0)
        || (quad[1][1] - quad[0][1]).abs() > (quad[1][0] - quad[0][0]).abs() * 0.15
    {
        return None;
    }
    let left = quad
        .iter()
        .map(|p| p[0])
        .fold(f32::INFINITY, f32::min)
        .floor() as u32;
    let top = quad
        .iter()
        .map(|p| p[1])
        .fold(f32::INFINITY, f32::min)
        .floor() as u32;
    let right = quad.iter().map(|p| p[0]).fold(0.0_f32, f32::max).ceil() as u32;
    let bottom = quad.iter().map(|p| p[1]).fold(0.0_f32, f32::max).ceil() as u32;
    (right > left + 6 && bottom > top + 7).then_some([left, top, right, bottom])
}

fn confirmed(target: &str, readings: &[CellReading]) -> Option<f32> {
    // Two views, both models, no conflicting reading; these are evidence gates,
    // not calibrated probabilities. Never select the maximum-scoring variant.
    if readings.len() != 4
        || readings
            .iter()
            .any(|r| r.text.trim() != target || !r.confidence.is_finite() || r.confidence < 0.70)
        || [false, true].into_iter().any(|alternate| {
            let scores: Vec<_> = readings
                .iter()
                .filter(|r| r.alternate == alternate)
                .map(|r| r.confidence)
                .collect();
            scores.len() != 2 || scores.into_iter().fold(0.0_f32, f32::max) < 0.85
        })
    {
        return None;
    }
    readings.iter().map(|r| r.confidence).min_by(f32::total_cmp)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(text: &str, x: f32, y: f32, width: f32) -> OcrLine {
        OcrLine {
            text: text.into(),
            confidence: 0.6,
            quad: [[x, y], [x + width, y], [x + width, y + 20.0], [x, y + 20.0]],
        }
    }

    #[test]
    fn triggers_only_short_damaged_labels_and_skips_case_only_changes() {
        assert_eq!(suspicious_label(&line("ЕA.", 0.0, 0.0, 30.0)), Some("Ед."));
        assert_eq!(suspicious_label(&line("Еd.", 0.0, 0.0, 30.0)), Some("Ед."));
        for text in [
            "Цена",
            "ЦеНа",
            "ЦЕНА",
            "22%",
            "123",
            "ИНН123",
            "Нина",
            "произвольное имя",
        ] {
            assert_eq!(
                suspicious_label(&line(text, 0.0, 0.0, 30.0)),
                None,
                "{text}"
            );
        }
    }

    #[test]
    fn requires_two_models_and_two_views_without_a_confident_conflict() {
        let mut readings: Vec<_> = [0.73, 0.94, 0.86, 0.82]
            .into_iter()
            .enumerate()
            .map(|(i, confidence)| CellReading {
                alternate: i % 2 == 1,
                text: "Ед.".into(),
                confidence,
            })
            .collect();
        assert_eq!(confirmed("Ед.", &readings), Some(0.73));
        readings[2].text = "ЕA.".into();
        readings[2].confidence = 0.99;
        assert_eq!(confirmed("Ед.", &readings), None);
        readings[2].text = "Ед.".into();
        readings[2].confidence = 0.84;
        assert_eq!(confirmed("Ед.", &readings), None);
        assert_eq!(confirmed("Ед.", &readings[..2]), None);
    }

    #[test]
    fn plans_only_the_confirmed_header_band_and_limits_retries() {
        let mut header = line("Товары (работы, услуги)", 10.0, 40.0, 220.0);
        header.confidence = 0.95;
        let mut page = OcrPage {
            page_number: 1,
            width: 800,
            height: 600,
            text: String::new(),
            warnings: vec![],
            lines: vec![
                header,
                line("ЕA.", 300.0, 40.0, 35.0),
                line("Еd.", 400.0, 40.0, 35.0),
                line("ЕA.", 500.0, 40.0, 35.0),
                line("ЕA.", 300.0, 200.0, 35.0),
            ],
        };
        assert_eq!(plan(&page), vec![(1, "Ед."), (2, "Ед.")]);
        page.lines[0].confidence = 0.89;
        assert!(plan(&page).is_empty());
    }

    #[test]
    fn rejects_the_adjacent_body_row_even_within_the_old_center_tolerance() {
        let mut header = line("Товары (работы, услуги)", 10.0, 40.0, 220.0);
        header.confidence = 0.95;
        let mut page = OcrPage {
            page_number: 1,
            width: 800,
            height: 600,
            text: String::new(),
            warnings: vec![],
            lines: vec![header, line("ЕA.", 300.0, 60.0, 35.0)],
        };
        // Centers differ by one line height: the former 1.5-height guard accepted it.
        assert!(plan(&page).is_empty());
        page.lines[1] = line("ЕA.", 300.0, 50.0, 35.0);
        assert_eq!(plan(&page), vec![(1, "Ед.")]);
    }
}
