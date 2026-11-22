use std::collections::BTreeMap;

use crate::{OcrLine, OcrPage, labels::is_invoice_term, numbers::printed_numbers};

const RELIABLE_NUMERIC_SCORE: f32 = 0.85;

pub(crate) fn supports_higher_resolution(primary: &OcrPage, candidate: &OcrPage) -> bool {
    if candidate
        .warnings
        .iter()
        .any(|warning| warning == "orientation_uncertain")
    {
        return false;
    }
    let original_labels = anchors(&primary.text);
    let new_labels = anchors(&candidate.text);
    if new_labels.len() < 2
        || new_labels == original_labels
        || original_labels
            .iter()
            .any(|(label, count)| new_labels.get(label).unwrap_or(&0) < count)
    {
        return false;
    }
    let mut candidate_numbers: Vec<_> = candidate
        .lines
        .iter()
        .filter_map(NumberRegion::from_line)
        .collect();
    candidate_numbers.sort_by(|left, right| left.left.total_cmp(&right.left));
    primary
        .lines
        .iter()
        .filter(|line| line.confidence >= RELIABLE_NUMERIC_SCORE)
        .filter_map(NumberRegion::from_line)
        .filter(|region| {
            region
                .numbers
                .iter()
                .flat_map(|number| number.chars())
                .filter(char::is_ascii_digit)
                .take(2)
                .count()
                >= 2
        })
        .all(|region| region.is_read_nearby(&candidate_numbers))
}

fn anchors(text: &str) -> BTreeMap<String, usize> {
    let mut counts = BTreeMap::new();
    for token in text.split(|ch| !matches!(ch, 'А'..='я' | 'Ё' | 'ё' | '-')) {
        let token = token.to_lowercase();
        if is_invoice_term(&token) || matches!(token.as_str(), "инн" | "получатель") {
            *counts.entry(token).or_default() += 1;
        }
    }
    counts
}

struct NumberRegion {
    left: f32,
    top: f32,
    right: f32,
    bottom: f32,
    numbers: Vec<String>,
}

impl NumberRegion {
    fn from_line(line: &OcrLine) -> Option<Self> {
        let numbers = printed_numbers(&line.text);
        if numbers.is_empty() {
            return None;
        }
        Some(Self {
            left: line.quad.iter().map(|p| p[0]).fold(f32::INFINITY, f32::min),
            top: line.quad.iter().map(|p| p[1]).fold(f32::INFINITY, f32::min),
            right: line
                .quad
                .iter()
                .map(|p| p[0])
                .fold(f32::NEG_INFINITY, f32::max),
            bottom: line
                .quad
                .iter()
                .map(|p| p[1])
                .fold(f32::NEG_INFINITY, f32::max),
            numbers,
        })
    }

    fn is_read_in(&self, tokens: &[impl AsRef<str>]) -> bool {
        tokens.windows(self.numbers.len()).any(|window| {
            window
                .iter()
                .map(AsRef::as_ref)
                .eq(self.numbers.iter().map(String::as_str))
        })
    }

    fn is_read_nearby(&self, alternatives: &[Self]) -> bool {
        let padding = ((self.bottom - self.top) * 0.35).max(4.0);
        let mut split = Vec::new();
        for candidate in alternatives {
            if candidate.right < self.left - padding
                || candidate.left > self.right + padding
                || candidate.top.max(self.top) > candidate.bottom.min(self.bottom) + padding / 2.0
            {
                continue;
            }
            if self.is_read_in(&candidate.numbers) {
                return true;
            }
            let cx = (candidate.left + candidate.right) / 2.0;
            let cy = (candidate.top + candidate.bottom) / 2.0;
            if (self.left - padding..=self.right + padding).contains(&cx)
                && (self.top - padding..=self.bottom + padding).contains(&cy)
            {
                split.extend(candidate.numbers.iter().map(String::as_str));
            }
        }
        self.is_read_in(&split)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(heading: &str, numbers: &[(&str, f32, f32)]) -> OcrPage {
        OcrPage {
            page_number: 1,
            width: 400,
            height: 800,
            text: heading.into(),
            warnings: vec![],
            lines: numbers
                .iter()
                .map(|&(text, x, y)| OcrLine {
                    text: text.into(),
                    confidence: 0.99,
                    quad: [[x, y], [x + 20., y], [x + 20., y + 14.], [x, y + 14.]],
                })
                .collect(),
        }
    }

    #[test]
    fn requires_new_anchors_and_preserves_numbers_in_place() {
        let original = page("Счет ИНН", &[("1234", 20., 30.)]);
        assert!(supports_higher_resolution(
            &original,
            &page("Счет ИНН НДС", &[("1234", 15., 30.)])
        ));
        assert!(!supports_higher_resolution(
            &original,
            &page("Счет ИНН", &[("1234", 20., 30.)])
        ));
        assert!(!supports_higher_resolution(
            &original,
            &page("Счет НДС", &[("1234", 20., 30.)])
        ));
        assert!(!supports_higher_resolution(
            &original,
            &page("Счет ИНН НДС", &[("1235", 20., 30.), ("1234", 20., 60.)])
        ));
    }
}
