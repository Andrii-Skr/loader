use std::fs::{self, File};
use std::io::{self, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use anyhow::{Context, Result, ensure};
use clap::{Parser, Subcommand, ValueEnum};
use image::{ImageFormat, Rgb, RgbImage};
use imageproc::drawing::draw_line_segment_mut;
use loader_ocr::{
    OCR_SCHEMA_VERSION, OcrDocument, OcrEngine, RasterDependencyError, RecognizeOptions, assets,
    render_page,
};

#[derive(Parser)]
#[command(version, about = "Recognize scanned text locally")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Recognize text in one PDF, PNG or JPEG file.
    Recognize {
        input: PathBuf,
        /// Directory containing the verified OCR models and dictionary.
        #[arg(long, value_name = "DIR")]
        models_dir: PathBuf,
        /// Path to the verified ONNX Runtime shared library.
        #[arg(long, value_name = "PATH")]
        ort_library: PathBuf,
        /// Output format written to stdout.
        #[arg(long, value_enum, default_value = "text")]
        format: OutputFormat,
    },
    /// Draw the detected regions on the source raster for local inspection.
    Overlay {
        input: PathBuf,
        /// JSON output from recognizing this input.
        #[arg(long, value_name = "JSON")]
        results: PathBuf,
        /// Directory for the generated overlay PNGs.
        #[arg(long, value_name = "DIR")]
        output_dir: PathBuf,
    },
}

#[derive(Clone, Copy, ValueEnum)]
enum OutputFormat {
    Text,
    Json,
}

fn main() -> ExitCode {
    match run(Cli::parse().command) {
        Ok(()) => ExitCode::SUCCESS,
        Err((code, error)) => {
            eprintln!("loader-ocr: {error:#}");
            ExitCode::from(code)
        }
    }
}

fn run(command: Command) -> Result<(), (u8, anyhow::Error)> {
    let options = RecognizeOptions::default();
    match command {
        Command::Recognize {
            input,
            models_dir,
            ort_library,
            format,
        } => {
            assets::verify(&models_dir, &ort_library).map_err(|error| (2, error))?;
            let mut engine =
                OcrEngine::new(&models_dir, &ort_library).map_err(|error| (2, error))?;
            let document = engine
                .recognize(&input, &options)
                .map_err(process_failure)?;
            write_document(&document, format).map_err(process_failure)
        }
        Command::Overlay {
            input,
            results,
            output_dir,
        } => write_overlays(&input, &results, &output_dir, &options).map_err(process_failure),
    }
}

fn process_failure(error: anyhow::Error) -> (u8, anyhow::Error) {
    let code = if error.is::<RasterDependencyError>() {
        2
    } else {
        1
    };
    (code, error)
}

fn write_document(document: &OcrDocument, format: OutputFormat) -> Result<()> {
    let mut stdout = BufWriter::new(io::stdout().lock());
    match format {
        OutputFormat::Text => write_text(
            &mut stdout,
            document.pages.iter().map(|page| page.text.as_str()),
        )?,
        OutputFormat::Json => {
            serde_json::to_writer_pretty(&mut stdout, document)?;
            writeln!(stdout)?;
        }
    }
    stdout.flush().context("writing OCR output")
}

fn write_text<'a>(
    output: &mut impl Write,
    pages: impl IntoIterator<Item = &'a str>,
) -> io::Result<()> {
    for (index, page) in pages.into_iter().enumerate() {
        if index > 0 {
            output.write_all(b"\n\x0c\n")?;
        }
        output.write_all(page.as_bytes())?;
    }
    writeln!(output)
}

fn write_overlays(
    input: &Path,
    results: &Path,
    output_dir: &Path,
    options: &RecognizeOptions,
) -> Result<()> {
    let json = File::open(results).context("opening OCR results")?;
    let document: OcrDocument =
        serde_json::from_reader(BufReader::new(json)).context("reading OCR results JSON")?;
    ensure!(
        document.schema_version == OCR_SCHEMA_VERSION,
        "unsupported OCR results version"
    );
    ensure!(!document.pages.is_empty(), "OCR results contain no pages");
    fs::create_dir_all(output_dir).context("creating overlay directory")?;
    for page in document.pages {
        let mut raster = render_page(input, page.page_number, options)?;
        ensure!(
            raster.dimensions() == (page.width, page.height),
            "source raster size does not match the OCR results for page {}",
            page.page_number
        );
        for line in page.lines {
            draw_quad(&mut raster, line.quad);
        }
        raster
            .save_with_format(
                output_dir.join(format!("page-{:04}.png", page.page_number)),
                ImageFormat::Png,
            )
            .with_context(|| format!("writing overlay for page {}", page.page_number))?;
    }
    Ok(())
}

fn draw_quad(image: &mut RgbImage, quad: [[f32; 2]; 4]) {
    let points = quad.map(|[x, y]| {
        (
            x.clamp(0.0, (image.width() - 1) as f32),
            y.clamp(0.0, (image.height() - 1) as f32),
        )
    });
    for (index, start) in points.into_iter().enumerate() {
        let end = points[(index + 1) % points.len()];
        draw_line_segment_mut(image, start, end, Rgb([218, 46, 46]));
    }
}

#[cfg(test)]
mod tests {
    use super::{Rgb, RgbImage, draw_quad, write_text};

    #[test]
    fn text_preserves_blank_pages_and_cyrillic() {
        let mut output = Vec::new();
        write_text(&mut output, ["Счёт", "", "Підсумок"]).unwrap();
        assert_eq!(output, "Счёт\n\x0c\n\n\x0c\nПідсумок\n".as_bytes());
    }

    #[test]
    fn overlay_draws_a_quadrilateral_without_repainting_its_interior() {
        let white = Rgb([255, 255, 255]);
        let mut image = RgbImage::from_pixel(9, 9, white);
        draw_quad(&mut image, [[4.0, 0.0], [8.0, 4.0], [4.0, 8.0], [0.0, 4.0]]);
        assert_ne!(*image.get_pixel(6, 2), white);
        assert_eq!(*image.get_pixel(4, 4), white);
    }
}
