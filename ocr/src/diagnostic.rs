//! Local, opt-in QA access to fixed source crops. Not part of the production CLI.

use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{RecognizeOptions, assets, geometry::rectify, model::Models, render_page};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CropCase {
    pub id: String,
    pub image: PathBuf,
    pub quad: [[f32; 2]; 4],
    #[serde(default)]
    pub raster_sha256: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CropReading {
    pub id: String,
    pub raster_sha256: String,
    pub quad: [[f32; 2]; 4],
    pub crop_width: u32,
    pub crop_height: u32,
    pub primary: LineDiagnostic,
    pub secondary: LineDiagnostic,
    pub cell_variants: Vec<VariantReading>,
}

#[derive(Serialize)]
pub struct VariantReading {
    pub alternate: bool,
    pub text: String,
    pub confidence: f32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LineDiagnostic {
    pub text: String,
    pub confidence: f32,
    pub input_width: u32,
    pub steps: usize,
    pub classes: usize,
    /// Greedy emissions before trim_padding_suffix; not a probability of text correctness.
    pub pre_trim_minimum_character_score: f32,
    pub pre_trim_p10_character_score: f32,
    pub pre_trim_mean_character_margin: f32,
    pub blank_fraction: f32,
    #[serde(skip)]
    pub input: Vec<f32>,
    #[serde(skip)]
    pub scores: Vec<f32>,
}

/// Read independently specified source quads with the production rectifier and models.
/// Expected transcripts are intentionally absent from this interface.
pub fn read_crops(
    cases: &[CropCase],
    models_dir: &Path,
    runtime: &Path,
    output_dir: &Path,
    export_tensors: bool,
    cell_variants: bool,
) -> Result<Vec<CropReading>> {
    validate_cases(cases)?;
    ensure!(
        !output_dir.exists() || std::fs::read_dir(output_dir)?.next().is_none(),
        "diagnostic output directory is not empty"
    );
    assets::verify(models_dir, runtime)?;
    std::fs::create_dir_all(output_dir)?;
    let mut models = Models::open(models_dir, runtime)?;
    let mut readings = Vec::with_capacity(cases.len());
    for case in cases {
        let raster_sha256 = format!("{:x}", Sha256::digest(std::fs::read(&case.image)?));
        ensure!(
            case.raster_sha256
                .as_ref()
                .is_none_or(|expected| *expected == raster_sha256),
            "source raster checksum differs from crop manifest"
        );
        let source = render_page(&case.image, 1, &RecognizeOptions::default())?;
        ensure!(
            case.quad.iter().flatten().all(|x| x.is_finite()),
            "nonfinite crop quad"
        );
        ensure!(
            case.quad.iter().all(|[x, y]| *x >= 0.0
                && *y >= 0.0
                && *x <= source.width() as f32
                && *y <= source.height() as f32),
            "crop quad outside source raster"
        );
        let crop = rectify(&source, case.quad).context("degenerate diagnostic quad")?;
        crop.save(output_dir.join(format!("{}.png", case.id)))?;
        let mut primary = models.diagnose_line(&crop, false)?;
        let mut secondary = models.diagnose_line(&crop, true)?;
        let variants = if cell_variants {
            let left = case
                .quad
                .iter()
                .map(|p| p[0])
                .fold(f32::INFINITY, f32::min)
                .floor() as u32;
            let top = case
                .quad
                .iter()
                .map(|p| p[1])
                .fold(f32::INFINITY, f32::min)
                .floor() as u32;
            let right = case
                .quad
                .iter()
                .map(|p| p[0])
                .fold(0.0_f32, f32::max)
                .ceil() as u32;
            let bottom = case
                .quad
                .iter()
                .map(|p| p[1])
                .fold(0.0_f32, f32::max)
                .ceil() as u32;
            crate::native_crop::read_cell(&mut models, &source, [left, top, right, bottom])?
                .map(|r| {
                    r.readings
                        .into_iter()
                        .map(|r| VariantReading {
                            alternate: r.alternate,
                            text: r.text,
                            confidence: r.confidence,
                        })
                        .collect()
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        if export_tensors {
            for (role, reading) in [("primary", &primary), ("secondary", &secondary)] {
                for (kind, values) in [("input", &reading.input), ("scores", &reading.scores)] {
                    let bytes: Vec<u8> = values.iter().flat_map(|x| x.to_le_bytes()).collect();
                    std::fs::write(
                        output_dir.join(format!("{}.{role}.{kind}.f32", case.id)),
                        bytes,
                    )?;
                }
            }
        }
        // Tensor sidecars are optional and must not accumulate in a large crop run.
        primary.input.clear();
        primary.input.shrink_to_fit();
        primary.scores.clear();
        primary.scores.shrink_to_fit();
        secondary.input.clear();
        secondary.input.shrink_to_fit();
        secondary.scores.clear();
        secondary.scores.shrink_to_fit();
        readings.push(CropReading {
            id: case.id.clone(),
            raster_sha256,
            quad: case.quad,
            crop_width: crop.width(),
            crop_height: crop.height(),
            primary,
            secondary,
            cell_variants: variants,
        });
    }
    Ok(readings)
}

fn validate_cases(cases: &[CropCase]) -> Result<()> {
    let mut ids = HashSet::new();
    for case in cases {
        ensure!(
            !case.id.is_empty()
                && case.id.len() <= 80
                && case
                    .id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_')),
            "invalid anonymous crop identifier"
        );
        ensure!(ids.insert(&case.id), "duplicate anonymous crop identifier");
        ensure!(
            case.quad.iter().flatten().all(|x| x.is_finite()),
            "nonfinite crop quad"
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn case(id: &str) -> CropCase {
        CropCase {
            id: id.into(),
            image: PathBuf::from("not-opened.png"),
            quad: [[0.0, 0.0], [10.0, 0.0], [10.0, 10.0], [0.0, 10.0]],
            raster_sha256: None,
        }
    }

    #[test]
    fn rejects_duplicate_identifiers_before_any_output_can_be_overwritten() {
        assert!(validate_cases(&[case("anonymous-01"), case("anonymous-01")]).is_err());
        assert!(validate_cases(&[case("anonymous-01"), case("anonymous-02")]).is_ok());
    }

    #[test]
    fn rejects_filename_traversal_and_nonfinite_geometry() {
        assert!(validate_cases(&[case("../private")]).is_err());
        let mut invalid = case("anonymous-01");
        invalid.quad[0][0] = f32::NAN;
        assert!(validate_cases(&[invalid]).is_err());
    }
}
