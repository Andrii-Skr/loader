pub mod assets;
mod cell_noise;
#[cfg(feature = "diagnostics")]
pub mod diagnostic;
mod evidence;
mod geometry;
mod header;
mod identity;
mod label_retry;
mod labels;
mod model;
mod native_cells;
mod native_crop;
mod numbers;
mod quantity_cell;
mod raster;
mod rules;

use std::path::Path;

use anyhow::{Context, Result, ensure};
use image::RgbImage;
use serde::{Deserialize, Serialize};

use evidence::supports_higher_resolution;
use geometry::{Quad, Rotation, is_horizontal, rectify};
use header::{
    independently_read_label, normalize_inn_label, recover_compact_label, suspicious_compact_label,
};
use labels::normalize_invoice_terms;
use model::Models;
use native_cells::{
    recover_price_behind_stamp, repair_joined_quantities, repair_joined_units, repair_native_cells,
    repair_ruled_units,
};
use raster::RasterSource;
pub use raster::{RasterDependencyError, RecognizeOptions, render_page};
use rules::{agrees_with_cells, joined_number_parts, split_at_rule};

pub const OCR_SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrDocument {
    pub schema_version: u32,
    pub models: OcrModels,
    pub pages: Vec<OcrPage>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct OcrModels {
    pub detector: String,
    pub recognizer: String,
    pub orientation: String,
    #[serde(
        rename = "headerRecognizer",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub header_recognizer: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrPage {
    pub page_number: u32,
    pub width: u32,
    pub height: u32,
    pub text: String,
    pub lines: Vec<OcrLine>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct OcrLine {
    pub text: String,
    pub confidence: f32,
    pub quad: [[f32; 2]; 4],
}

pub struct OcrEngine {
    models: Models,
}

impl OcrEngine {
    /// Load the models and runtime previously checked by [assets::verify].
    pub fn new(models_dir: &Path, ort_library: &Path) -> Result<Self> {
        Ok(Self {
            models: Models::open(models_dir, ort_library)?,
        })
    }

    pub fn recognize(&mut self, input: &Path, options: &RecognizeOptions) -> Result<OcrDocument> {
        let source = RasterSource::open(input, options)?;
        let mut page_numbers = options
            .pages
            .clone()
            .unwrap_or_else(|| (1..=source.page_count).collect());
        ensure!(
            !page_numbers.is_empty()
                && page_numbers
                    .iter()
                    .all(|page| (1..=source.page_count).contains(page)),
            "requested pages must be within 1..={}",
            source.page_count
        );
        page_numbers.sort_unstable();
        page_numbers.dedup();
        let pages = page_numbers
            .into_iter()
            .map(|number| {
                let image = source.render(number, options)?;
                self.recognize_page(&image, number)
                    .with_context(|| format!("could not recognize page {number}"))
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(OcrDocument {
            schema_version: OCR_SCHEMA_VERSION,
            models: OcrModels {
                detector: assets::DETECTOR_ID.into(),
                recognizer: assets::RECOGNIZER_ID.into(),
                orientation: assets::ORIENTATION_ID.into(),
                header_recognizer: assets::HEADER_RECOGNIZER_ID.into(),
            },
            pages,
        })
    }

    fn recognize_page(&mut self, source: &RgbImage, page_number: u32) -> Result<OcrPage> {
        let primary = self.recognize_at_scale(source, page_number, 960)?;
        let can_retry = source.width().max(source.height()) > 960
            && (!primary.lines.is_empty() || has_contrast(source));
        let mut page = if can_retry {
            match self.recognize_at_scale(source, page_number, 1280) {
                Ok(candidate) if supports_higher_resolution(&primary, &candidate) => candidate,
                _ => primary,
            }
        } else {
            primary
        };
        repair_native_cells(&mut self.models, source, &mut page);
        recover_price_behind_stamp(&mut self.models, source, &mut page);
        repair_joined_units(&mut self.models, source, &mut page);
        repair_joined_quantities(&mut self.models, source, &mut page);
        repair_ruled_units(&mut self.models, source, &mut page);
        label_retry::repair_table_labels(&mut self.models, source, &mut page);
        identity::repair_paired_identity(&mut self.models, source, &mut page);
        cell_noise::remove_confirmed_cell_noise(&mut self.models, source, &mut page);
        quantity_cell::repair_missing_quantities(&mut self.models, source, &mut page);
        Ok(page)
    }

    fn recognize_at_scale(
        &mut self,
        source: &RgbImage,
        page_number: u32,
        long_edge: u32,
    ) -> Result<OcrPage> {
        let (width, height) = source.dimensions();
        let ([primary, alternatives @ ..], mut orientation_confident) =
            self.models.orientations(source)?;
        let (mut lines, quality) = self.read_at_rotation(source, primary, long_edge)?;
        if !quality.substantial() && has_contrast(source) {
            for alternative in alternatives.into_iter().take(2) {
                let (candidate, candidate_quality) =
                    self.read_at_rotation(source, alternative, long_edge)?;
                if candidate_quality.clearly_better_than(quality) {
                    lines = candidate;
                    orientation_confident = true;
                    break;
                }
            }
        }
        let mut warnings = Vec::new();
        if !lines.is_empty() && !orientation_confident {
            warnings.push("orientation_uncertain".into());
        }
        if lines.iter().any(|line| line.confidence < 0.50) {
            warnings.push("low_confidence_text".into());
        }
        Ok(OcrPage {
            page_number,
            width,
            height,
            text: lines
                .iter()
                .map(|line| line.text.as_str())
                .collect::<Vec<_>>()
                .join("\n"),
            lines,
            warnings,
        })
    }

    fn read_at_rotation(
        &mut self,
        source: &RgbImage,
        rotation: Rotation,
        long_edge: u32,
    ) -> Result<(Vec<OcrLine>, ReadingQuality)> {
        let (width, height) = source.dimensions();
        let rotated = rotation.apply(source);
        let image = rotated.as_ref().unwrap_or(source);
        let quads = self.models.detect(image, long_edge)?;
        let mut lines = Vec::with_capacity(quads.len());
        let mut quality = ReadingQuality::default();
        let mut remaining_rule_retries = 12;
        let mut remaining_header_retries = 2;
        for quad in quads {
            let Some(crop) = rectify(image, quad) else {
                continue;
            };
            let (text, confidence) = self.models.recognize_line(&crop)?;
            let mut text = normalize_inn_label(&text).unwrap_or(text);
            if remaining_header_retries > 0
                && is_horizontal(quad)
                && let Some(digits) = suspicious_compact_label(&text)
            {
                remaining_header_retries -= 1;
                let (reading, score) = self.models.recognize_header_line(&crop)?;
                if score >= 0.85 && independently_read_label(&reading, digits) {
                    text = recover_compact_label(&text);
                }
            }
            let text = normalize_invoice_terms(&text).unwrap_or(text);
            if !text.is_empty() {
                if is_horizontal(quad) {
                    quality.observe(&text, confidence);
                    if remaining_rule_retries > 0
                        && let Some(parts) = joined_number_parts(&text)
                        && let Some(cells) = split_at_rule(image, quad)
                    {
                        remaining_rule_retries -= 1;
                        if let Some(recognized) =
                            self.read_cells(image, cells, parts, confidence)?
                        {
                            lines.extend(recognized.map(|mut line| {
                                line.quad = rotation.to_source(line.quad, width, height);
                                line
                            }));
                            continue;
                        }
                    }
                }
                lines.push(OcrLine {
                    text,
                    confidence,
                    quad: rotation.to_source(quad, width, height),
                });
            }
        }
        Ok((lines, quality))
    }

    fn read_cells(
        &mut self,
        image: &RgbImage,
        [left, right]: [Quad; 2],
        original: (&str, &str),
        original_confidence: f32,
    ) -> Result<Option<[OcrLine; 2]>> {
        let (Some(left_crop), Some(right_crop)) = (rectify(image, left), rectify(image, right))
        else {
            return Ok(None);
        };
        let (number, left_confidence) = self.models.recognize_line(&left_crop)?;
        let (suffix, right_confidence) = self.models.recognize_line(&right_crop)?;
        Ok((left_confidence >= 0.70
            && right_confidence >= 0.60
            && agrees_with_cells(original, &number, &suffix))
        .then_some([
            OcrLine {
                text: number,
                confidence: left_confidence,
                quad: left,
            },
            OcrLine {
                // The right crop confirms a distinct letter region. Keep the first reading
                // when the two passes disagree about its spelling.
                text: original.1.to_owned(),
                confidence: if suffix == original.1 {
                    right_confidence
                } else {
                    original_confidence
                },
                quad: right,
            },
        ]))
    }
}

#[derive(Clone, Copy, Default)]
struct ReadingQuality {
    regions: usize,
    characters: usize,
}

impl ReadingQuality {
    fn observe(&mut self, text: &str, confidence: f32) {
        let characters = text.chars().filter(|ch| ch.is_alphanumeric()).count();
        if confidence >= 0.75 && characters >= 3 {
            self.regions += 1;
            self.characters += characters;
        }
    }

    fn substantial(self) -> bool {
        self.regions >= 3 && self.characters >= 24
    }

    fn clearly_better_than(self, primary: Self) -> bool {
        self.substantial() && self.characters >= primary.characters + 12.max(primary.characters / 2)
    }
}

fn has_contrast(image: &RgbImage) -> bool {
    // Skip repeated inference on uniformly blank pages.
    let first = image.get_pixel(0, 0);
    image.pixels().any(|pixel| {
        pixel
            .0
            .iter()
            .zip(first.0)
            .any(|(channel, baseline)| channel.abs_diff(baseline) >= 48)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wrong_quarter_turn_yields_to_several_clear_regions_but_not_one_token() {
        let mut primary = ReadingQuality::default();
        for _ in 0..15 {
            primary.observe("Il", 0.51);
        }
        let mut alternative = ReadingQuality::default();
        alternative.observe("1234567890123456789012345", 0.99);
        assert!(!alternative.clearly_better_than(primary));
        alternative.observe("Кількість", 0.91);
        alternative.observe("Счёт", 0.92);
        assert!(alternative.clearly_better_than(primary));
        assert!(!alternative.clearly_better_than(alternative));
    }
}
