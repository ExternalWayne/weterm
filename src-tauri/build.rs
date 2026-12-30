use std::env;
use std::path::PathBuf;
use std::process::Command;

fn main() {
    tauri_build::build();
    println!("cargo:rerun-if-changed=src/macos_file_promise.m");
    println!("cargo:rerun-if-changed=src/ios_folder_picker.m");
    println!("cargo:rerun-if-changed=src/ios_qr_scanner.m");

    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        build_macos_file_promise();
    }
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("ios") {
        build_ios_helpers();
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

fn build_ios_helpers() {
    let out_dir = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR"));
    let target = env::var("TARGET").expect("TARGET");
    let arch = env::var("CARGO_CFG_TARGET_ARCH").expect("CARGO_CFG_TARGET_ARCH");
    let arch = match arch.as_str() {
        "aarch64" | "arm64" => "arm64",
        "x86_64" => "x86_64",
        other => panic!("unsupported iOS architecture for folder picker: {other}"),
    };
    let is_simulator = env::var("CARGO_CFG_TARGET_ABI").as_deref() == Ok("sim")
        || target.contains("sim");
    let sdk = if is_simulator {
        "iphonesimulator"
    } else {
        "iphoneos"
    };
    let sdk_path = match env::var_os("SDKROOT") {
        Some(path) if !path.is_empty() => PathBuf::from(path),
        _ => {
            let output = Command::new("xcrun")
                .args(["--sdk", sdk, "--show-sdk-path"])
                .output()
                .expect("xcrun is required to build the iOS folder picker");
            assert!(
                output.status.success(),
                "xcrun could not locate the {sdk} SDK"
            );
            PathBuf::from(String::from_utf8(output.stdout).expect("SDK path is UTF-8").trim())
        }
    };
    let clang_target = if is_simulator {
        format!("{arch}-apple-ios15.0-simulator")
    } else {
        format!("{arch}-apple-ios15.0")
    };
    let mut objects = Vec::new();
    for name in ["ios_folder_picker", "ios_qr_scanner"] {
        let object = out_dir.join(format!("{name}.o"));
        let status = Command::new("clang")
            .args(["-c", "-fobjc-arc", "-fblocks", "-isysroot"])
            .arg(&sdk_path)
            .args(["-target", &clang_target])
            .arg(format!("src/{name}.m"))
            .arg("-o")
            .arg(&object)
            .status()
            .expect("clang is required to build iOS helpers");
        assert!(status.success(), "clang failed to build {name}");
        objects.push(object);
    }
    let archive = out_dir.join("libweterm_ios_helpers.a");
    let status = Command::new("ar")
        .arg("crus")
        .arg(&archive)
        .args(objects)
        .status()
        .expect("ar is required to archive iOS helpers");
    assert!(status.success(), "ar failed to archive iOS helpers");

    println!("cargo:rustc-link-search=native={}", out_dir.display());
    println!("cargo:rustc-link-lib=static=weterm_ios_helpers");
    println!("cargo:rustc-link-lib=framework=AVFoundation");
    println!("cargo:rustc-link-lib=framework=UIKit");
    println!("cargo:rustc-link-lib=framework=Foundation");
    println!("cargo:rustc-link-lib=framework=UniformTypeIdentifiers");
}
