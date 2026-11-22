//! Recover only a visually reread separator in a role-bound, opaque tax-ID pair.

use image::RgbImage;

use crate::{
    OcrLine, OcrPage,
    geometry::rectify,
    header::valid_inn,
    model::Models,
    native_crop::{CellReading, read_ink_cell},
};

struct OpaquePair<'a> {
    start: usize,
    end: usize,
    digits: &'a str,
    tax_length: usize,
}

fn skip_space(text: &str, at: &mut usize) {
    while let Some(c) = text[*at..].chars().next() {
        if !c.is_whitespace() {
            break;
        }
        *at += c.len_utf8();
    }
}

fn take(text: &str, at: &mut usize, allowed: &[char]) -> bool {
    let Some(c) = text[*at..].chars().next() else {
        return false;
    };
    if !c
        .to_uppercase()
        .next()
        .is_some_and(|c| allowed.contains(&c))
    {
        return false;
    }
    *at += c.len_utf8();
    true
}

fn after_label(text: &str) -> Option<usize> {
    let mut at = 0;
    skip_space(text, &mut at);
    if !take(text, &mut at, &['И'])
        || !take(text, &mut at, &['Н', 'H'])
        || !take(text, &mut at, &['Н', 'H'])
    {
        return None;
    }
    skip_space(text, &mut at);
    if !take(text, &mut at, &['/']) {
        return None;
    }
    skip_space(text, &mut at);
    if !take(text, &mut at, &['К', 'K'])
        || !take(text, &mut at, &['П'])
        || !take(text, &mut at, &['П'])
    {
        return None;
    }
    skip_space(text, &mut at);
    if text[at..].starts_with(':') {
        at += 1;
        skip_space(text, &mut at);
    }
    Some(at)
}

fn opaque_pair(text: &str) -> Option<OpaquePair<'_>> {
    let start = after_label(text)?;
    let length = text[start..].bytes().take_while(u8::is_ascii_digit).count();
    if !matches!(length, 20 | 22) {
        return None;
    }
    let end = start + length;
    if text[end..].starts_with(char::is_alphanumeric) {
        return None;
    }
    Some(OpaquePair {
        start,
        end,
        digits: &text[start..end],
        tax_length: length - 10,
    })
}

fn literal_pair(text: &str) -> Option<(&str, &str)> {
    let mut at = after_label(text)?;
    let start = at;
    at += text[at..].bytes().take_while(u8::is_ascii_digit).count();
    let tax = &text[start..at];
    if !valid_inn(tax) {
        return None;
    }
    skip_space(text, &mut at);
    if !take(text, &mut at, &['/']) {
        return None;
    }
    skip_space(text, &mut at);
    let start = at;
    at += text[at..].bytes().take_while(u8::is_ascii_digit).count();
    if at - start != 9 || text[at..].starts_with(char::is_alphanumeric) {
        return None;
    }
    Some((tax, &text[start..at]))
}

fn bounds(line: &OcrLine) -> Option<[u32; 4]> {
    let q = line.quad;
    if q.iter().flatten().any(|x| !x.is_finite() || *x < 0.0)
        || (q[1][1] - q[0][1]).abs() > (q[1][0] - q[0][0]).abs() * 0.15
    {
        return None;
    }
    let x0 = q.iter().map(|p| p[0]).fold(f32::INFINITY, f32::min).floor() as u32;
    let y0 = q.iter().map(|p| p[1]).fold(f32::INFINITY, f32::min).floor() as u32;
    let x1 = q.iter().map(|p| p[0]).fold(0.0_f32, f32::max).ceil() as u32;
    let y1 = q.iter().map(|p| p[1]).fold(0.0_f32, f32::max).ceil() as u32;
    (x1 > x0 + 20 && y1 > y0 + 7).then_some([x0, y0, x1, y1])
}

fn role_bound(page: &OcrPage, index: usize) -> bool {
    let Some([left, top, _, bottom]) = bounds(&page.lines[index]) else {
        return false;
    };
    page.lines
        .iter()
        .filter(|role| {
            if !role.confidence.is_finite()
                || role.confidence < 0.85
                || !matches!(
                    role.text
                        .trim()
                        .trim_end_matches(':')
                        .to_lowercase()
                        .as_str(),
                    "поставщик" | "покупатель" | "плательщик" | "продавец"
                )
            {
                return false;
            }
            let Some([_, y0, right, y1]) = bounds(role) else {
                return false;
            };
            right < left
                && bottom.min(y1).saturating_sub(top.max(y0)) * 2 >= (bottom - top).min(y1 - y0)
        })
        .count()
        == 1
}

fn confirm<'a>(
    original: &OpaquePair<'_>,
    readings: &'a [CellReading],
) -> Option<(&'a str, &'a str, f32)> {
    if readings.len() != 4
        || readings
            .iter()
            .any(|r| !r.confidence.is_finite() || r.confidence < 0.90)
        || [false, true]
            .into_iter()
            .any(|alternate| readings.iter().filter(|r| r.alternate == alternate).count() != 2)
    {
        return None;
    }
    let (tax, kpp) = literal_pair(&readings[0].text)?;
    // No ID digit may be replaced: only the extra glyph at the printed separator.
    if tax.len() != original.tax_length
        || original.digits[..tax.len()] != *tax
        || original.digits[tax.len() + 1..] != *kpp
    {
        return None;
    }
    if readings
        .iter()
        .any(|r| literal_pair(&r.text) != Some((tax, kpp)))
    {
        return None;
    }
    let confidence = readings
        .iter()
        .map(|r| r.confidence)
        .min_by(f32::total_cmp)?;
    Some((tax, kpp, confidence))
}

pub(crate) fn repair_paired_identity(models: &mut Models, source: &RgbImage, page: &mut OcrPage) {
    let indices: Vec<_> = page
        .lines
        .iter()
        .enumerate()
        .filter(|(i, l)| opaque_pair(&l.text).is_some() && role_bound(page, *i))
        .take(2)
        .map(|(i, _)| i)
        .collect();
    let mut changed = false;
    for index in indices {
        let original = &page.lines[index];
        let Some(opaque) = opaque_pair(&original.text) else {
            continue;
        };
        let Some(crop) = rectify(source, original.quad) else {
            continue;
        };
        let Ok(positions) = models.primary_positions(&crop) else {
            continue;
        };
        let raw: String = positions.iter().map(|(c, _)| *c).collect();
        let Some(aligned) = opaque_pair(&raw) else {
            continue;
        };
        if aligned.digits != opaque.digits {
            continue;
        }
        let count = raw[..aligned.end].chars().count();
        let (Some((_, last)), Some((_, next))) =
            (positions.get(count.saturating_sub(1)), positions.get(count))
        else {
            continue;
        };
        let end = (last + next) / 2.0;
        let mut readings = Vec::new();
        for delta in [-6.0_f32, 6.0] {
            let fraction = (end + delta) / crop.width() as f32;
            if !(0.1..0.9).contains(&fraction) {
                break;
            }
            let [tl, tr, br, bl] = original.quad;
            let interpolate = |a: [f32; 2], b: [f32; 2]| {
                [
                    a[0] + fraction * (b[0] - a[0]),
                    a[1] + fraction * (b[1] - a[1]),
                ]
            };
            let prefix = OcrLine {
                text: String::new(),
                confidence: 0.0,
                quad: [tl, interpolate(tl, tr), interpolate(bl, br), bl],
            };
            let Some(boxes) = bounds(&prefix) else { break };
            if boxes[2] > source.width() || boxes[3] > source.height() {
                break;
            }
            let Ok(mut next) = read_ink_cell(models, source, boxes) else {
                break;
            };
            readings.append(&mut next);
        }
        let Some((tax, kpp, confidence)) = confirm(&opaque, &readings) else {
            continue;
        };
        let text = format!(
            "{}{tax}/{kpp}{}",
            &original.text[..opaque.start],
            &original.text[opaque.end..]
        );
        // A retry never increases the original whole-line confidence.
        let confidence = original.confidence.min(confidence);
        page.lines[index].text = text;
        page.lines[index].confidence = confidence;
        changed = true;
    }
    if changed {
        page.text = page
            .lines
            .iter()
            .map(|l| l.text.as_str())
            .collect::<Vec<_>>()
            .join("\n");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn opaque_tokens_are_only_candidates_not_parseable_pairs() {
        let text = "ИНН/КПП 12345678940123456789 Демо";
        let opaque = opaque_pair(text).unwrap();
        assert_eq!(opaque.tax_length, 10);
        assert!(literal_pair(text).is_none());
        for text in [
            "ИНН 12345678940123456789",
            "ИНН/КПП 1234567894/123456789",
            "ИНН/КПП 1234567894123456789",
            "ИНН/КПП 12345678940123456789X",
        ] {
            assert!(opaque_pair(text).is_none(), "{text}");
        }
    }
    #[test]
    fn requires_literal_separator_two_models_and_two_views_without_changing_id_digits() {
        let original = opaque_pair("ИНН/КПП 12345678940123456789 Демо").unwrap();
        let mut readings: Vec<_> = (0..4)
            .map(|i| CellReading {
                alternate: i % 2 == 1,
                text: "ИНН/КПП 1234567894/123456789".into(),
                confidence: 0.97,
            })
            .collect();
        assert_eq!(
            confirm(&original, &readings),
            Some(("1234567894", "123456789", 0.97))
        );
        readings[1].text = "ИНН/КПП 1234567894/123456788".into();
        assert!(confirm(&original, &readings).is_none());
        readings[1].text = "ИНН/КПП 12345678940123456789".into();
        assert!(confirm(&original, &readings).is_none());
        assert!(confirm(&original, &readings[..2]).is_none());
    }
    #[test]
    fn a_bank_or_a_different_party_row_cannot_authorize_the_retry() {
        let line = |text: &str, x: f32, y: f32, w: f32| OcrLine {
            text: text.into(),
            confidence: 0.99,
            quad: [[x, y], [x + w, y], [x + w, y + 30.0], [x, y + 30.0]],
        };
        let mut page = OcrPage {
            page_number: 1,
            width: 1000,
            height: 1000,
            text: String::new(),
            warnings: vec![],
            lines: vec![
                line("Покупатель", 10.0, 100.0, 180.0),
                line("ИНН/КПП 12345678940123456789", 250.0, 100.0, 600.0),
            ],
        };
        assert!(role_bound(&page, 1));
        page.lines[0].text = "Банк получателя".into();
        assert!(!role_bound(&page, 1));
        page.lines[0] = line("Покупатель", 10.0, 140.0, 180.0);
        assert!(!role_bound(&page, 1));
        page.lines[0] = line("Покупатель", 10.0, 100.0, 180.0);
        page.lines.push(line("Поставщик", 20.0, 100.0, 180.0));
        assert!(!role_bound(&page, 1));
    }
}
