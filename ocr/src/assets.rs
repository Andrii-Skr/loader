use std::{collections::BTreeMap, fs::File, io, path::Path};

use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use sha2::{Digest, Sha256};

pub const DETECTOR_ID: &str = "PP-OCRv5_mobile_det_onnx@e6f4fa85f00e168c862bc462aebca69eef9b3d3d";
pub const RECOGNIZER_ID: &str =
    "eslav_PP-OCRv5_mobile_rec_onnx@9a32171fc5718746875e1a261818884517975013";
pub const ORIENTATION_ID: &str =
    "PP-LCNet_x1_0_doc_ori_onnx@7330ab7039123e46af2dc03154b9969aa412c61d";

pub const HEADER_RECOGNIZER_ID: &str =
    "cyrillic_PP-OCRv5_mobile_rec_onnx@2cef88145434beb8afa9dd82d77d799eb1ad7b29";

#[derive(Deserialize)]
struct Manifest {
    models: BTreeMap<String, Model>,
    runtime: Runtime,
}

#[derive(Deserialize)]
struct Model {
    repository: String,
    revision: String,
    files: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Runtime {
    library_sha256: String,
}

pub fn verify(models_dir: &Path, ort_library: &Path) -> Result<()> {
    let manifest: Manifest = serde_json::from_str(include_str!("../assets.lock.json"))?;
    for (role, id) in [
        ("detector", DETECTOR_ID),
        ("recognizer", RECOGNIZER_ID),
        ("orientation", ORIENTATION_ID),
        ("header_recognizer", HEADER_RECOGNIZER_ID),
    ] {
        let model = manifest.models.get(role).context("missing pinned model")?;
        ensure!(
            id == format!("{}@{}", model.repository, model.revision),
            "model identifier differs from the asset lock for {role}"
        );
        for (file, checksum) in &model.files {
            verify_file(&models_dir.join(role).join(file), checksum)?;
        }
    }
    verify_file(ort_library, &manifest.runtime.library_sha256)
}

fn verify_file(path: &Path, expected: &str) -> Result<()> {
    let mut file = File::open(path).with_context(|| format!("open asset {}", path.display()))?;
    let mut hasher = Sha256::new();
    io::copy(&mut file, &mut hasher).with_context(|| format!("read asset {}", path.display()))?;
    ensure!(
        format!("{:x}", hasher.finalize()) == expected,
        "SHA-256 mismatch for {}",
        path.display()
    );
    Ok(())
}
