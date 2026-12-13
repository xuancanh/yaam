use std::fs;
use std::path::Path;

/// Run Tauri's build-time code generation and generate the embedded asset
/// table for the code-split mobile companion (`src/domains/remote-dist/assets`).
fn main() {
    generate_remote_assets();
    tauri_build::build()
}

fn generate_remote_assets() {
    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR").unwrap();
    let out_dir = std::env::var("OUT_DIR").unwrap();
    let assets_dir = Path::new(&manifest_dir).join("src/domains/remote-dist/assets");
    println!("cargo:rerun-if-changed=src/domains/remote-dist/assets");
    println!("cargo:rerun-if-changed=src/domains/remote-app.html");

    let mut entries: Vec<(String, String, String)> = Vec::new();
    if let Ok(rd) = fs::read_dir(&assets_dir) {
        for entry in rd.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let ct = match path.extension().and_then(|e| e.to_str()) {
                Some("js") | Some("mjs") => "application/javascript; charset=utf-8",
                Some("css") => "text/css; charset=utf-8",
                Some("svg") => "image/svg+xml",
                Some("woff2") => "font/woff2",
                Some("wasm") => "application/wasm",
                Some("json") => "application/json; charset=utf-8",
                _ => "application/octet-stream",
            };
            let abs = path.canonicalize().unwrap_or_else(|_| path.clone());
            entries.push((name.to_string(), ct.to_string(), abs.to_string_lossy().to_string()));
        }
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));

    // remote-app.html and remote-dist/ are copied separately by
    // `npm run build:mobile`; a shell naming a chunk that is not embedded
    // serves the phone a blank page.
    let shell = fs::read_to_string(Path::new(&manifest_dir).join("src/domains/remote-app.html")).unwrap_or_default();
    for part in shell.split("/assets/").skip(1) {
        let name = part.split(['"', '\'', ' ', '>']).next().unwrap_or_default();
        if !entries.iter().any(|(n, _, _)| n == name) {
            println!("cargo:warning=remote-app.html references /assets/{name}, which is not in remote-dist/assets (rerun `npm run build:mobile`)");
        }
    }

    let mut code = String::from(
        "pub fn embedded_remote_asset(name: &str) -> Option<(&'static str, &'static [u8])> {\n    match name {\n",
    );
    for (name, ct, abs) in entries {
        code.push_str(&format!(
            "        {name:?} => Some(({ct:?}, include_bytes!({abs:?}))),\n"
        ));
    }
    code.push_str("        _ => None,\n    }\n}\n");
    fs::write(Path::new(&out_dir).join("remote_assets.rs"), code).unwrap();
}
