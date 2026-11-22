use std::fs::File;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, ensure};
use image::RgbImage;
use image::imageops::{FilterType, crop_imm, resize};
use ort::environment::Environment;
use ort::ep::CPU;
use ort::logging::LogLevel;
use ort::session::Session;
use ort::session::builder::AutoDevicePolicy;
use ort::value::Tensor;
use serde::Deserialize;

use crate::geometry::{
    DetectionSettings, MAX_RECOGNITION_WIDTH, Quad, RECOGNITION_HEIGHT, Rotation, detect_quads,
};

const IMAGE_NET_MEANS: [f32; 3] = [0.485, 0.456, 0.406];
const IMAGE_NET_STDS: [f32; 3] = [0.229, 0.224, 0.225];
const ORIENTATION_SIZE: u32 = 224;
const ORIENTATION_RESIZE_SHORT: u32 = 256;
const MIN_ORIENTATION_SCORE: f32 = 0.60;
const BGR: [usize; 3] = [2, 1, 0];
const RGB: [usize; 3] = [0, 1, 2];

pub(crate) struct Models {
    environment: Environment,
    model_directory: PathBuf,
    header_recognizer: Option<(Session, Vec<String>)>,
    detector: Session,
    recognizer: Session,
    orientation: Session,
    detection: DetectionSettings,
    dictionary: Vec<String>,
}

impl Models {
    pub(crate) fn open(directory: &Path, runtime: &Path) -> Result<Self> {
        let environment = ort::init_from(runtime)
            .context("cannot load ONNX Runtime")?
            .with_telemetry(false)
            .build()
            .context("cannot initialize ONNX Runtime")?;
        let detector = load_session(&environment, directory, "detector")?;
        let recognizer = load_session(&environment, directory, "recognizer")?;
        let orientation = load_session(&environment, directory, "orientation")?;

        let detector_config: DetectorConfig = serde_yaml::from_reader(
            File::open(directory.join("detector/inference.yml")).context("open detector config")?,
        )
        .context("parse detector config")?;
        let dictionary = load_dictionary(directory, "recognizer", 519)?;

        let post = detector_config.post_process;
        ensure!(
            (0.0..=1.0).contains(&post.thresh)
                && (0.0..=1.0).contains(&post.box_thresh)
                && (0.0..=10.0).contains(&post.unclip_ratio)
                && (1..=1000).contains(&post.max_candidates),
            "unexpected detector postprocessing configuration"
        );
        Ok(Self {
            environment,
            model_directory: directory.to_owned(),
            header_recognizer: None,
            detector,
            recognizer,
            orientation,
            dictionary,
            detection: DetectionSettings {
                bitmap_threshold: post.thresh,
                box_threshold: post.box_thresh,
                unclip_ratio: post.unclip_ratio,
                max_candidates: post.max_candidates,
            },
        })
    }

    pub(crate) fn orientations(&mut self, image: &RgbImage) -> Result<([Rotation; 4], bool)> {
        let (width, height) = image.dimensions();
        // Taking the source crop before resizing avoids a huge intermediate for very wide inputs.
        let crop_side = (width.min(height) * ORIENTATION_SIZE / ORIENTATION_RESIZE_SHORT).max(1);
        let crop = crop_imm(
            image,
            (width - crop_side) / 2,
            (height - crop_side) / 2,
            crop_side,
            crop_side,
        )
        .to_image();
        let scaled = resize(
            &crop,
            ORIENTATION_SIZE,
            ORIENTATION_SIZE,
            FilterType::Triangle,
        );
        let input = Tensor::from_array((
            [1, 3, ORIENTATION_SIZE as usize, ORIENTATION_SIZE as usize],
            planar_input(
                &scaled,
                ORIENTATION_SIZE,
                RGB,
                IMAGE_NET_MEANS,
                IMAGE_NET_STDS,
            ),
        ))?;
        let outputs = self.orientation.run(ort::inputs![input])?;
        let (shape, scores) = outputs[0].try_extract_tensor::<f32>()?;
        ensure!(shape[..] == [1, 4], "unexpected orientation tensor shape");
        ranked_orientations(scores)
    }

    pub(crate) fn detect(&mut self, image: &RgbImage, long_edge: u32) -> Result<Vec<Quad>> {
        let (source_width, source_height) = image.dimensions();
        let (width, height) = detection_dimensions(source_width, source_height, long_edge);
        let resized = resize(image, width, height, FilterType::Triangle);
        let input = Tensor::from_array((
            [1, 3, height as usize, width as usize],
            planar_input(&resized, width, BGR, IMAGE_NET_MEANS, IMAGE_NET_STDS),
        ))?;
        let outputs = self.detector.run(ort::inputs![input])?;
        let (shape, probabilities) = outputs[0].try_extract_tensor::<f32>()?;
        ensure!(
            shape[..] == [1, 1, i64::from(height), i64::from(width)],
            "unexpected detector tensor shape"
        );
        Ok(detect_quads(
            probabilities,
            width,
            height,
            source_width,
            source_height,
            &self.detection,
        ))
    }

    pub(crate) fn recognize_line(&mut self, image: &RgbImage) -> Result<(String, f32)> {
        read_line(&mut self.recognizer, &self.dictionary, image, true)
    }

    /// Approximate CTC centers for a rare, independently corroborated prefix retry.
    /// They locate source pixels; they never determine replacement characters.
    pub(crate) fn primary_positions(&mut self, image: &RgbImage) -> Result<Vec<(char, f32)>> {
        ensure!(
            image.height() == RECOGNITION_HEIGHT
                && (2..=MAX_RECOGNITION_WIDTH).contains(&image.width()),
            "unexpected prefix crop shape"
        );
        let width = image
            .width()
            .next_multiple_of(8)
            .clamp(320, MAX_RECOGNITION_WIDTH);
        let input = Tensor::from_array((
            [1, 3, RECOGNITION_HEIGHT as usize, width as usize],
            planar_input(image, width, BGR, [0.5; 3], [0.5; 3]),
        ))?;
        let outputs = self.recognizer.run(ort::inputs![input])?;
        let (shape, scores) = outputs[0].try_extract_tensor::<f32>()?;
        ensure!(
            valid_prefix_shape(shape, self.dictionary.len()),
            "unexpected prefix tensor shape"
        );
        let step_width = width as f32 / shape[1] as f32;
        let mut previous = 0;
        let mut positions = Vec::new();
        for (step, row) in scores.chunks_exact(self.dictionary.len()).enumerate() {
            let (label, _) = best_score(row).context("invalid prefix CTC scores")?;
            if label != 0 && label != previous {
                positions.extend(
                    self.dictionary[label]
                        .chars()
                        .map(|c| (c, (step as f32 + 0.5) * step_width)),
                );
            }
            previous = label;
        }
        Ok(positions)
    }

    pub(crate) fn recognize_header_line(&mut self, image: &RgbImage) -> Result<(String, f32)> {
        if self.header_recognizer.is_none() {
            let session = load_session(
                &self.environment,
                &self.model_directory,
                "header_recognizer",
            )?;
            let dictionary = load_dictionary(&self.model_directory, "header_recognizer", 852)?;
            self.header_recognizer = Some((session, dictionary));
        }
        let (session, dictionary) = self
            .header_recognizer
            .as_mut()
            .expect("loaded header model");
        read_line(session, dictionary, image, false)
    }

    #[cfg(feature = "diagnostics")]
    pub(crate) fn diagnose_line(
        &mut self,
        image: &RgbImage,
        secondary: bool,
    ) -> Result<crate::diagnostic::LineDiagnostic> {
        if secondary {
            if self.header_recognizer.is_none() {
                self.header_recognizer = Some((
                    load_session(
                        &self.environment,
                        &self.model_directory,
                        "header_recognizer",
                    )?,
                    load_dictionary(&self.model_directory, "header_recognizer", 852)?,
                ));
            }
            let (session, dictionary) = self
                .header_recognizer
                .as_mut()
                .expect("loaded header model");
            diagnose_session(session, dictionary, image, false)
        } else {
            diagnose_session(&mut self.recognizer, &self.dictionary, image, true)
        }
    }
}

fn valid_prefix_shape(shape: &[i64], classes: usize) -> bool {
    shape.len() == 3 && shape[0] == 1 && shape[1] > 0 && shape[2] == classes as i64
}

#[cfg(feature = "diagnostics")]
fn diagnose_session(
    session: &mut Session,
    dictionary: &[String],
    image: &RgbImage,
    suppress_padding: bool,
) -> Result<crate::diagnostic::LineDiagnostic> {
    let width = image
        .width()
        .next_multiple_of(8)
        .clamp(320, MAX_RECOGNITION_WIDTH);
    let values = planar_input(image, width, BGR, [0.5; 3], [0.5; 3]);
    let input = Tensor::from_array((
        [1, 3, RECOGNITION_HEIGHT as usize, width as usize],
        values.clone(),
    ))?;
    let outputs = session.run(ort::inputs![input])?;
    let (shape, scores) = outputs[0].try_extract_tensor::<f32>()?;
    ensure!(
        shape.len() == 3 && shape[0] == 1 && shape[2] == dictionary.len() as i64,
        "unexpected diagnostic tensor shape"
    );
    let steps = shape[1] as usize;
    let geometry = (suppress_padding && width > image.width()).then(|| CtcGeometry {
        step_width: width as f32 / steps as f32,
        content_width: (image.width() - 1) as f32,
    });
    let (text, confidence) = decode_ctc(scores, dictionary, geometry)?;
    let mut previous = 0;
    let mut blanks = 0;
    let mut characters = Vec::new();
    let mut margins = Vec::new();
    for row in scores.chunks_exact(dictionary.len()) {
        let (label, score) = best_score(row).context("invalid diagnostic CTC scores")?;
        blanks += usize::from(label == 0);
        if label != 0 && label != previous {
            characters.push(score.clamp(0.0, 1.0));
            let second = row
                .iter()
                .enumerate()
                .filter(|(i, _)| *i != label)
                .map(|(_, s)| *s)
                .fold(0.0_f32, f32::max);
            margins.push((score - second).max(0.0));
        }
        previous = label;
    }
    characters.sort_by(f32::total_cmp);
    let minimum = characters.first().copied().unwrap_or(0.0);
    let p10 = characters
        .get(characters.len().saturating_sub(1) / 10)
        .copied()
        .unwrap_or(0.0);
    Ok(crate::diagnostic::LineDiagnostic {
        text,
        confidence,
        input_width: width,
        steps,
        classes: dictionary.len(),
        pre_trim_minimum_character_score: minimum,
        pre_trim_p10_character_score: p10,
        pre_trim_mean_character_margin: if margins.is_empty() {
            0.0
        } else {
            margins.iter().sum::<f32>() / margins.len() as f32
        },
        blank_fraction: blanks as f32 / steps.max(1) as f32,
        input: values,
        scores: scores.to_vec(),
    })
}

fn read_line(
    recognizer: &mut Session,
    dictionary: &[String],
    image: &RgbImage,
    suppress_padding: bool,
) -> Result<(String, f32)> {
    let width = image
        .width()
        .next_multiple_of(8)
        .clamp(320, MAX_RECOGNITION_WIDTH);
    let input = Tensor::from_array((
        [1, 3, RECOGNITION_HEIGHT as usize, width as usize],
        planar_input(image, width, BGR, [0.5; 3], [0.5; 3]),
    ))?;
    let outputs = recognizer.run(ort::inputs![input])?;
    let (shape, scores) = outputs[0].try_extract_tensor::<f32>()?;
    ensure!(
        shape.len() == 3 && shape[0] == 1 && shape[2] == dictionary.len() as i64,
        "unexpected recognition tensor shape"
    );
    let geometry = (suppress_padding && width > image.width()).then(|| CtcGeometry {
        step_width: width as f32 / shape[1] as f32,
        content_width: (image.width() - 1) as f32,
    });
    decode_ctc(scores, dictionary, geometry)
}

fn load_dictionary(directory: &Path, role: &str, alphabet_size: usize) -> Result<Vec<String>> {
    let config: RecognitionConfig = serde_yaml::from_reader(
        File::open(directory.join(role).join("inference.yml"))
            .with_context(|| format!("open {role} config"))?,
    )
    .with_context(|| format!("parse {role} config"))?;
    let mut dictionary = vec![String::new()];
    dictionary.extend(config.post_process.character_dict);
    dictionary.push(String::from(" "));
    ensure!(
        dictionary.len() == alphabet_size,
        "unexpected {role} alphabet"
    );
    Ok(dictionary)
}

fn load_session(environment: &Environment, models: &Path, role: &str) -> Result<Session> {
    // SessionBuilder errors can own a non-Sync builder. Keep diagnostics while dropping it.
    let configure = |error: ort::Error<ort::session::builder::SessionBuilder>| {
        anyhow::anyhow!("configure {role} ONNX session: {error}")
    };
    Session::builder(environment)?
        .with_auto_device(AutoDevicePolicy::PreferCPU)
        .map_err(configure)?
        .with_execution_providers([CPU::default().build().error_on_failure()])
        .map_err(configure)?
        .with_log_level(LogLevel::Error)
        .map_err(configure)?
        .with_intra_threads(2)
        .map_err(configure)?
        .commit_from_file(models.join(role).join("inference.onnx"))
        .with_context(|| format!("load {role} ONNX model"))
}

fn detection_dimensions(width: u32, height: u32, long_edge: u32) -> (u32, u32) {
    let scale = (long_edge as f32 / width.max(height) as f32).min(1.0);
    let resize_side = |side: u32| ((side as f32 * scale / 32.0).round() as u32).max(1) * 32;
    (resize_side(width), resize_side(height))
}

fn planar_input(
    image: &RgbImage,
    padded_width: u32,
    channel_order: [usize; 3],
    means: [f32; 3],
    deviations: [f32; 3],
) -> Vec<f32> {
    let plane_size = padded_width as usize * image.height() as usize;
    let mut values = vec![0.0; plane_size * 3];
    for (x, y, pixel) in image.enumerate_pixels() {
        let position = (y * padded_width + x) as usize;
        for (plane, &channel) in channel_order.iter().enumerate() {
            values[plane * plane_size + position] =
                (f32::from(pixel[channel]) / 255.0 - means[plane]) / deviations[plane];
        }
    }
    values
}

fn best_score(scores: &[f32]) -> Option<(usize, f32)> {
    let mut best = None;
    for (index, &score) in scores.iter().enumerate() {
        if !score.is_finite() {
            return None;
        }
        if best.is_none_or(|(_, previous)| score > previous) {
            best = Some((index, score));
        }
    }
    best
}

fn ranked_orientations(scores: &[f32]) -> Result<([Rotation; 4], bool)> {
    let (_, score) = best_score(scores).context("invalid orientation scores")?;
    let confident = score >= MIN_ORIENTATION_SCORE;
    let mut labels = [0, 1, 2, 3];
    labels.sort_by(|&left, &right| scores[right].total_cmp(&scores[left]));
    if !confident {
        let upright = labels
            .iter()
            .position(|&label| label == 0)
            .expect("upright label present");
        labels[..=upright].rotate_right(1);
    }
    // Labels are the counterclockwise correction to apply to the input.
    let rotations = [
        Rotation::None,
        Rotation::Counterclockwise90,
        Rotation::Counterclockwise180,
        Rotation::Counterclockwise270,
    ];
    Ok((labels.map(|label| rotations[label]), confident))
}

struct CtcGeometry {
    step_width: f32,
    content_width: f32,
}

#[derive(Clone, Copy)]
struct AlignedGlyph {
    position: f32,
    confidence: f32,
}

fn decode_ctc(
    scores: &[f32],
    dictionary: &[String],
    geometry: Option<CtcGeometry>,
) -> Result<(String, f32)> {
    let mut previous = 0;
    let mut text = String::new();
    let mut confidence = 0.0;
    let mut count = 0;
    let mut last_digits = [None, None];
    for (step, timestep) in scores.chunks_exact(dictionary.len()).enumerate() {
        let (label, score) = best_score(timestep).context("invalid CTC scores")?;
        if label != 0 && label != previous {
            let symbol = &dictionary[label];
            let score = score.clamp(0.0, 1.0);
            text.push_str(symbol);
            confidence += score;
            count += 1;
            if let Some(geometry) = &geometry
                && !symbol.chars().all(char::is_whitespace)
            {
                let digit =
                    (symbol.len() == 1 && symbol.as_bytes()[0].is_ascii_digit()).then(|| {
                        AlignedGlyph {
                            position: (step as f32 + 0.5) * geometry.step_width
                                / geometry.content_width,
                            confidence: score,
                        }
                    });
                last_digits = [last_digits[1], digit];
            }
        }
        previous = label;
    }
    // Keep the original mean score, including the suppressed symbol, for a conservative report.
    Ok((
        trim_padding_suffix(text.trim(), last_digits).to_owned(),
        if count == 0 {
            0.0
        } else {
            confidence / count as f32
        },
    ))
}

fn trim_padding_suffix(text: &str, [prior, last]: [Option<AlignedGlyph>; 2]) -> &str {
    let (Some(prior), Some(last)) = (prior, last) else {
        return text;
    };
    // A final weak spike well outside the real crop cannot establish another printed digit.
    if prior.position > 0.95
        || prior.confidence < 0.85
        || last.position < 1.5
        || last.confidence > 0.65
    {
        return text;
    }
    let Some((integral, fractional)) = text.split_once(['.', ',', '-']) else {
        return text;
    };
    if integral.starts_with(|ch: char| ch.is_ascii_digit())
        && integral
            .chars()
            .all(|ch| ch.is_ascii_digit() || matches!(ch, ' ' | '\u{a0}'))
        && fractional.len() == 3
        && fractional.bytes().all(|ch| ch.is_ascii_digit())
    {
        &text[..text.len() - 1]
    } else {
        text
    }
}

#[derive(Deserialize)]
struct DetectorConfig {
    #[serde(rename = "PostProcess")]
    post_process: DetectorPostProcess,
}

#[derive(Deserialize)]
struct DetectorPostProcess {
    thresh: f32,
    box_thresh: f32,
    unclip_ratio: f32,
    max_candidates: usize,
}

#[derive(Deserialize)]
struct RecognitionConfig {
    #[serde(rename = "PostProcess")]
    post_process: RecognitionPostProcess,
}

#[derive(Deserialize)]
struct RecognitionPostProcess {
    character_dict: Vec<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefix_alignment_rejects_empty_or_incompatible_sequence_shapes() {
        assert!(valid_prefix_shape(&[1, 80, 519], 519));
        for shape in [
            vec![1, 0, 519],
            vec![2, 80, 519],
            vec![1, 80, 852],
            vec![80, 519],
        ] {
            assert!(!valid_prefix_shape(&shape, 519));
        }
    }

    #[test]
    fn ctc_collapses_repeats_but_keeps_repeated_digits_separated_by_blank() {
        let dictionary = ["", "1", "Ї", " "].map(str::to_owned);
        let mut scores = Vec::new();
        for label in [1, 1, 0, 1, 3, 2, 0] {
            let mut row = [0.05; 4];
            row[label] = 0.85;
            scores.extend_from_slice(&row);
        }
        let (text, confidence) = decode_ctc(&scores, &dictionary, None).unwrap();
        assert_eq!(text, "11 Ї");
        assert!((confidence - 0.85).abs() < 0.001);
    }

    #[test]
    fn suppresses_only_a_weak_decimal_suffix_far_inside_model_padding() {
        let observed = Some(AlignedGlyph {
            position: 0.85,
            confidence: 0.94,
        });
        let padding = Some(AlignedGlyph {
            position: 2.1,
            confidence: 0.51,
        });
        assert_eq!(
            trim_padding_suffix("2 014,700", [observed, padding]),
            "2 014,70"
        );
        assert_eq!(
            trim_padding_suffix("2 014,70", [observed, padding]),
            "2 014,70"
        );
        assert_eq!(
            trim_padding_suffix("Код 2014,700", [observed, padding]),
            "Код 2014,700"
        );
        assert_eq!(
            trim_padding_suffix("2014,700", [observed, observed]),
            "2014,700"
        );
    }

    #[test]
    fn detector_dimensions_bound_aspect_and_round_to_stride() {
        assert_eq!(detection_dimensions(2480, 3508, 960), (672, 960));
        assert_eq!(detection_dimensions(3508, 2480, 960), (960, 672));
        assert_eq!(detection_dimensions(1, 100, 960), (32, 96));
    }

    #[test]
    fn keeps_opposite_quarter_turn_as_alternative_and_prefers_upright_on_uncertainty() {
        let (choices, confident) = ranked_orientations(&[0.06, 0.76, 0.07, 0.11]).unwrap();
        assert!(confident);
        assert_eq!(choices[0], Rotation::Counterclockwise90);
        assert_eq!(choices[1], Rotation::Counterclockwise270);
        let (choices, confident) = ranked_orientations(&[0.1, 0.2, 0.3, 0.4]).unwrap();
        assert!(!confident);
        assert_eq!(choices[0], Rotation::None);
        assert_eq!(choices[1], Rotation::Counterclockwise270);
    }

    #[test]
    fn image_channels_use_model_order_and_zero_padding() {
        let image = RgbImage::from_pixel(1, 1, image::Rgb([255, 127, 0]));
        let values = planar_input(&image, 2, BGR, [0.5; 3], [0.5; 3]);
        assert_eq!(
            [values[0], values[1], values[3], values[4], values[5]],
            [-1., 0., 0., 1., 0.]
        );
    }
}
