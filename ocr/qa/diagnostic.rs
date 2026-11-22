//! Compile explicitly with --features diagnostics; all outputs contain private OCR data.
use std::{fs::File, path::PathBuf};

use anyhow::{Context, Result, ensure};
use clap::Parser;
use loader_ocr::diagnostic::{CropCase, read_crops};

#[derive(Parser)]
struct Args {
    #[arg(long)]
    cases: PathBuf,
    #[arg(long)]
    models_dir: PathBuf,
    #[arg(long)]
    ort_library: PathBuf,
    #[arg(long)]
    output_dir: PathBuf,
    #[arg(long)]
    export_tensors: bool,
    #[arg(long)]
    cell_variants: bool,
}

fn main() -> Result<()> {
    let args = Args::parse();
    let private_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .context("repository root")?
        .join("tmp")
        .canonicalize()?;
    let target = if args.output_dir.exists() {
        args.output_dir.canonicalize()?
    } else {
        args.output_dir
            .parent()
            .context("output parent")?
            .canonicalize()?
    };
    ensure!(
        target.starts_with(private_root),
        "diagnostic outputs must stay under ignored tmp"
    );
    let cases: Vec<CropCase> = serde_json::from_reader(File::open(args.cases)?)?;
    let readings = read_crops(
        &cases,
        &args.models_dir,
        &args.ort_library,
        &args.output_dir,
        args.export_tensors,
        args.cell_variants,
    )?;
    serde_json::to_writer_pretty(
        File::create(args.output_dir.join("readings.private.json"))?,
        &readings,
    )?;
    println!("{{\"crops\":{}}}", readings.len());
    Ok(())
}
