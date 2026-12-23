use std::env;
use std::path::PathBuf;
use std::process::Command;

fn main() {
    tauri_build::build();
    println!("cargo:rerun-if-changed=src/macos_file_promise.m");

    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        build_macos_file_promise();
    }
}

fn build_macos_file_promise() {
    let out_dir = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR"));
    let arch = env::var("CARGO_CFG_TARGET_ARCH").expect("CARGO_CFG_TARGET_ARCH");
    let sdk = Command::new("xcrun")
        .args(["--sdk", "macosx", "--show-sdk-path"])
        .output()
        .expect("xcrun is required to build the macOS Finder file-promise bridge");
    assert!(sdk.status.success(), "xcrun could not locate the macOS SDK");
    let sdk_path = String::from_utf8(sdk.stdout).expect("SDK path is UTF-8");
    let sdk_path = sdk_path.trim();

    let object = out_dir.join("macos_file_promise.o");
    let archive = out_dir.join("libweterm_file_promise.a");
    let status = Command::new("clang")
        .args([
            "-c",
            "-fobjc-arc",
            "-fblocks",
            "-mmacosx-version-min=12.0",
            "-isysroot",
            sdk_path,
            "-arch",
            if arch == "aarch64" { "arm64" } else { "x86_64" },
            "src/macos_file_promise.m",
            "-o",
        ])
        .arg(&object)
        .status()
        .expect("clang is required to build the macOS Finder file-promise bridge");
    assert!(status.success(), "clang failed to build the macOS file-promise bridge");

    let status = Command::new("ar")
        .arg("crus")
        .arg(&archive)
        .arg(&object)
        .status()
        .expect("ar is required to archive the macOS file-promise bridge");
    assert!(status.success(), "ar failed to archive the macOS file-promise bridge");

    println!("cargo:rustc-link-search=native={}", out_dir.display());
    println!("cargo:rustc-link-lib=static=weterm_file_promise");
    println!("cargo:rustc-link-lib=framework=AppKit");
    println!("cargo:rustc-link-lib=framework=Foundation");
}
