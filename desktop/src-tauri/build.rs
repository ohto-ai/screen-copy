fn main() {
    // Tauri v2 会对自定义命令做 ACL 校验；为它们自动生成 allow-* 权限，
    // 再由 capabilities/default.json 显式授予 remote origin。
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "request_control_permission",
            "revoke_control",
            "display_info",
            "inject_input",
        ]),
    ))
    .expect("failed to run tauri-build");
}
