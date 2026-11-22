use std::fmt;
use std::fs::{self, File};
use std::io::{self, Cursor, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail, ensure};
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits, RgbImage};

const MAX_INPUT_BYTES: u64 = 100 * 1024 * 1024;
const MAX_RASTER_BYTES: u64 = 64 * 1024 * 1024;
const MAX_PIXELS: u64 = 20_000_000;
const MAX_DIMENSION: u32 = 8192;
const MAX_PAGES: u32 = 100;
const PROCESS_TIMEOUT: Duration = Duration::from_secs(30);

/// The renderer's executable could not be started.
#[derive(Debug)]
pub struct RasterDependencyError {
    program: &'static str,
    cause: io::Error,
}

impl fmt::Display for RasterDependencyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "could not start {} (Poppler): {}",
            self.program, self.cause
        )
    }
}

impl std::error::Error for RasterDependencyError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.cause)
    }
}

#[derive(Debug)]
pub struct RecognizeOptions {
    pub pdfinfo: PathBuf,
    pub pdftoppm: PathBuf,
    pub pages: Option<Vec<u32>>,
}

impl Default for RecognizeOptions {
    fn default() -> Self {
        Self {
            pdfinfo: "pdfinfo".into(),
            pdftoppm: "pdftoppm".into(),
            pages: None,
        }
    }
}

pub(crate) struct RasterSource {
    path: PathBuf,
    kind: InputKind,
    pub(crate) page_count: u32,
}

#[derive(Clone, Copy)]
enum InputKind {
    Pdf,
    Image(ImageFormat),
}

impl RasterSource {
    pub(crate) fn open(path: &Path, options: &RecognizeOptions) -> Result<Self> {
        let path = path.canonicalize().context("cannot locate input")?;
        let meta = fs::metadata(&path).context("cannot inspect input")?;
        ensure!(meta.is_file(), "input must be a regular file");
        ensure!(
            meta.len() <= MAX_INPUT_BYTES,
            "input exceeds the 100 MiB limit"
        );
        let mut header = Vec::with_capacity(1024);
        File::open(&path)
            .context("cannot open input")?
            .take(1024)
            .read_to_end(&mut header)?;
        let kind = if let Ok(format @ (ImageFormat::Png | ImageFormat::Jpeg)) =
            image::guess_format(&header)
        {
            InputKind::Image(format)
        } else if header.windows(5).any(|signature| signature == b"%PDF-") {
            InputKind::Pdf
        } else {
            bail!("unsupported input; expected PDF, PNG, or JPEG");
        };
        let page_count = match kind {
            InputKind::Pdf => {
                let mut command = Command::new(&options.pdfinfo);
                command.arg(&path);
                let info = poppler(command, "pdfinfo", 64 * 1024)
                    .context("could not read PDF page count")?;
                parse_page_count(&String::from_utf8_lossy(&info))?
            }
            InputKind::Image(_) => 1,
        };
        Ok(Self {
            path,
            kind,
            page_count,
        })
    }

    pub(crate) fn render(&self, page: u32, options: &RecognizeOptions) -> Result<RgbImage> {
        ensure!(
            (1..=self.page_count).contains(&page),
            "page {page} is outside 1..={}",
            self.page_count
        );
        match self.kind {
            InputKind::Pdf => {
                let mut command = Command::new(&options.pdftoppm);
                command
                    .arg("-f")
                    .arg(page.to_string())
                    .arg("-l")
                    .arg(page.to_string())
                    .args(["-cropbox", "-singlefile", "-png", "-scale-to", "3508"])
                    .arg(&self.path);
                let png = poppler(command, "pdftoppm", MAX_RASTER_BYTES)
                    .with_context(|| format!("could not rasterize PDF page {page}"))?;
                decode(ImageReader::with_format(Cursor::new(png), ImageFormat::Png))
            }
            InputKind::Image(format) => {
                let mut reader = ImageReader::open(&self.path).context("cannot read image")?;
                reader.set_format(format);
                decode(reader)
            }
        }
    }
}

/// Render a physical PDF page or the single raster page of an image.
pub fn render_page(input: &Path, page: u32, options: &RecognizeOptions) -> Result<RgbImage> {
    RasterSource::open(input, options)?.render(page, options)
}

fn decode(mut reader: ImageReader<impl io::BufRead + io::Seek>) -> Result<RgbImage> {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_DIMENSION);
    limits.max_image_height = Some(MAX_DIMENSION);
    limits.max_alloc = Some(160 * 1024 * 1024);
    reader.limits(limits);
    let mut decoder = reader
        .into_decoder()
        .context("cannot decode image header")?;
    let (width, height) = decoder.dimensions();
    ensure!(
        width > 0 && height > 0 && u64::from(width) * u64::from(height) <= MAX_PIXELS,
        "image exceeds the 20 megapixel limit"
    );
    let orientation = decoder
        .orientation()
        .context("cannot read image orientation")?;
    let mut image = DynamicImage::from_decoder(decoder).context("cannot decode image pixels")?;
    image.apply_orientation(orientation);

    if !image.color().has_alpha() {
        return Ok(image.into_rgb8());
    }
    let image = image.into_rgba8();
    Ok(RgbImage::from_fn(image.width(), image.height(), |x, y| {
        let [red, green, blue, alpha] = image.get_pixel(x, y).0;
        let alpha = u32::from(alpha);
        image::Rgb(
            [red, green, blue]
                .map(|color| ((u32::from(color) * alpha + 255 * (255 - alpha) + 127) / 255) as u8),
        )
    }))
}

fn parse_page_count(info: &str) -> Result<u32> {
    let count = info
        .lines()
        .find_map(|line| line.strip_prefix("Pages:"))
        .and_then(|value| value.trim().parse::<u32>().ok())
        .context("PDF page count unavailable")?;
    ensure!(
        (1..=MAX_PAGES).contains(&count),
        "PDF must contain 1 to 100 pages"
    );
    Ok(count)
}

fn poppler(mut command: Command, program: &'static str, max_bytes: u64) -> Result<Vec<u8>> {
    let mut child = command
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|cause| RasterDependencyError { program, cause })?;
    let stdout = child
        .stdout
        .take()
        .context("cannot capture Poppler output")?;
    let read_output = thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout.take(max_bytes + 1).read_to_end(&mut bytes)?;
        io::Result::Ok(bytes)
    });
    let deadline = Instant::now() + PROCESS_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(10)),
            result => {
                let _ = child.kill();
                let _ = child.wait();
                match result {
                    Err(error) => break Err(error).context("could not wait for Poppler"),
                    _ => bail!("{program} timed out"),
                }
            }
        }
    }?;
    let output = read_output
        .join()
        .map_err(|_| anyhow::anyhow!("could not collect Poppler output"))??;
    ensure!(
        output.len() as u64 <= max_bytes,
        "{program} exceeded its output limit"
    );
    ensure!(status.success(), "{program} failed ({status})");
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_page_count_only_from_poppler_pages_field() {
        assert_eq!(
            parse_page_count("Title: Pages: 8\nPages:    12\n").unwrap(),
            12
        );
        assert!(parse_page_count("Pages: 0").is_err());
        assert!(parse_page_count("Pages: 101").is_err());
        assert!(parse_page_count("Pages: NaN").is_err());
    }
}
