//! `ios::ddi` 单元测试模块。

use super::*;
use std::time::{SystemTime, UNIX_EPOCH};

fn make_temp_dir(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "logcat_ios_ddi_{tag}_{}_{nanos}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn discovers_personalized_cryptex_and_legacy_ddi_layouts() {
    let root = make_temp_dir("layouts");

    // Personalized DDI
    let p_dir = root.join("personalized/PersonalizedImages/Xcode_iOS_DDI_Personalized/Restore");
    std::fs::create_dir_all(&p_dir).unwrap();
    std::fs::write(p_dir.join("Image.dmg"), b"dmg").unwrap();
    std::fs::write(p_dir.join("Image.dmg.trustcache"), b"tc").unwrap();
    std::fs::write(p_dir.join("BuildManifest.plist"), b"plist").unwrap();
    assert_eq!(
        discover_local_personalized_ddi_in(&[root.join("personalized")]),
        Some(PersonalizedDdiPaths {
            image: p_dir.join("Image.dmg"),
            trustcache: p_dir.join("Image.dmg.trustcache"),
            build_manifest: p_dir.join("BuildManifest.plist"),
        })
    );

    // Cryptex1 DDI（合法清单 + 4 个载荷齐全）
    let c_dir = root.join("cryptex/Restore");
    std::fs::create_dir_all(&c_dir).unwrap();
    std::fs::write(c_dir.join("cryptex.dmg"), b"dmg").unwrap();
    std::fs::write(c_dir.join("cryptex.trustcache"), b"tc").unwrap();
    std::fs::write(c_dir.join("info.plist"), b"info").unwrap();
    std::fs::write(c_dir.join("volume.hash"), b"vh").unwrap();
    std::fs::write(
        c_dir.join("BuildManifest.plist"),
        br#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>SupportedProductTypes</key><array><string>iPhone16,1</string></array>
  <key>BuildIdentities</key><array><dict>
<key>Info</key><dict><key>Variant</key><string>iOS Developer Disk Image Cryptex</string></dict>
<key>Manifest</key><dict>
  <key>Cryptex1,GenericDmg</key><dict><key>Info</key><dict><key>Path</key><string>cryptex.dmg</string></dict></dict>
  <key>Cryptex1,GenericTrustCache</key><dict><key>Info</key><dict><key>Path</key><string>cryptex.trustcache</string></dict></dict>
  <key>Cryptex1,CryptexInfoPlist</key><dict><key>Info</key><dict><key>Path</key><string>info.plist</string></dict></dict>
  <key>Cryptex1,GenericVolume</key><dict><key>Info</key><dict><key>Path</key><string>volume.hash</string></dict></dict>
</dict>
  </dict></array>
</dict></plist>"#,
    )
    .unwrap();
    assert_eq!(
        discover_local_cryptex_ddi_in(&[root.join("cryptex")]),
        Some(c_dir)
    );

    // Legacy DDI
    let l_dir = root.join("legacy/16.4 (20E247)");
    std::fs::create_dir_all(&l_dir).unwrap();
    std::fs::write(l_dir.join("DeveloperDiskImage.dmg"), b"dmg").unwrap();
    std::fs::write(l_dir.join("DeveloperDiskImage.dmg.signature"), b"sig").unwrap();
    assert_eq!(
        discover_local_legacy_ddi_in(&[root.join("legacy")], 16, 4),
        Some((
            l_dir.join("DeveloperDiskImage.dmg"),
            l_dir.join("DeveloperDiskImage.dmg.signature"),
        ))
    );
    assert_eq!(
        discover_local_legacy_ddi_in(&[root.join("legacy")], 15, 7),
        None
    );

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn discovers_numbered_xcode_personalized_ddi_and_blocks_traversal() {
    let root = make_temp_dir("numbered_pdi");
    let r_dir = root.join("iOS_DDI/Restore");
    let fw_dir = r_dir.join("Firmware");
    std::fs::create_dir_all(&fw_dir).unwrap();
    let dmg = r_dir.join("022-22798-052.dmg");
    let tc = fw_dir.join("022-22798-052.dmg.trustcache");
    std::fs::write(&dmg, b"dmg").unwrap();
    std::fs::write(&tc, b"tc").unwrap();
    let manifest_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>BuildIdentities</key><array><dict>
<key>Manifest</key><dict>
  <key>PersonalizedDMG</key><dict><key>Info</key><dict><key>Path</key><string>022-22798-052.dmg</string></dict></dict>
  <key>LoadableTrustCache</key><dict><key>Info</key><dict><key>Path</key><string>Firmware/022-22798-052.dmg.trustcache</string></dict></dict>
</dict>
  </dict></array>
</dict></plist>"#;
    let mf = r_dir.join("BuildManifest.plist");
    std::fs::write(&mf, manifest_xml.as_bytes()).unwrap();

    assert_eq!(
        discover_local_personalized_ddi_in(std::slice::from_ref(&root)),
        Some(PersonalizedDdiPaths {
            image: dmg,
            trustcache: tc,
            build_manifest: mf,
        })
    );
    assert!(resolve_manifest_rel_path(&r_dir, "../escape.dmg").is_none());
    assert!(resolve_manifest_rel_path(&r_dir, "/etc/passwd").is_none());
    assert!(resolve_manifest_rel_path(&r_dir, "C:\\Windows\\system32").is_none());
    assert!(format_ddi_mount_error(&"failed connecting to gs.apple.com").contains("proxies"));

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn filters_non_ios_ddi_manifests_and_scans_depth_five() {
    let root = make_temp_dir("platform_filter");
    let make_ddi = |rel_dir: &str, product_type: &str| -> (PathBuf, PathBuf, PathBuf, PathBuf) {
        let r_dir = root.join(rel_dir);
        let fw_dir = r_dir.join("Firmware");
        std::fs::create_dir_all(&fw_dir).unwrap();
        let dmg = r_dir.join("022-00001.dmg");
        let tc = fw_dir.join("022-00001.dmg.trustcache");
        std::fs::write(&dmg, b"dmg").unwrap();
        std::fs::write(&tc, b"tc").unwrap();
        let manifest_xml = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>SupportedProductTypes</key><array><string>{product_type}</string></array>
  <key>BuildIdentities</key><array><dict>
<key>Info</key><dict><key>Variant</key><string>iOS Developer Disk Image Cryptex</string></dict>
<key>Manifest</key><dict>
  <key>PersonalizedDMG</key><dict><key>Info</key><dict><key>Path</key><string>022-00001.dmg</string></dict></dict>
  <key>LoadableTrustCache</key><dict><key>Info</key><dict><key>Path</key><string>Firmware/022-00001.dmg.trustcache</string></dict></dict>
  <key>Cryptex1,GenericDmg</key><dict><key>Info</key><dict><key>Path</key><string>022-00001.dmg</string></dict></dict>
  <key>Cryptex1,GenericTrustCache</key><dict><key>Info</key><dict><key>Path</key><string>Firmware/022-00001.dmg.trustcache</string></dict></dict>
  <key>Cryptex1,CryptexInfoPlist</key><dict><key>Info</key><dict><key>Path</key><string>022-00001.dmg</string></dict></dict>
  <key>Cryptex1,GenericVolume</key><dict><key>Info</key><dict><key>Path</key><string>022-00001.dmg</string></dict></dict>
</dict>
  </dict></array>
</dict></plist>"#
        );
        let mf = r_dir.join("BuildManifest.plist");
        std::fs::write(&mf, manifest_xml.as_bytes()).unwrap();
        (r_dir, dmg, tc, mf)
    };

    // 仅含 macOS / watchOS 镜像时均不得误匹配
    make_ddi("macOS_DDI/Restore", "Mac14,10");
    make_ddi("watchOS_DDI/Restore", "Watch6,1");
    assert_eq!(
        discover_local_personalized_ddi_in(std::slice::from_ref(&root)),
        None
    );
    assert_eq!(
        discover_local_cryptex_ddi_in(std::slice::from_ref(&root)),
        None
    );

    // 同时存在 iOS 镜像时均应精准命中 iOS_DDI/Restore
    let (ios_dir, ios_dmg, ios_tc, ios_mf) = make_ddi("iOS_DDI/Restore", "iPhone16,1");
    assert_eq!(
        discover_local_personalized_ddi_in(std::slice::from_ref(&root)),
        Some(PersonalizedDdiPaths {
            image: ios_dmg,
            trustcache: ios_tc,
            build_manifest: ios_mf,
        })
    );
    assert_eq!(
        discover_local_cryptex_ddi_in(std::slice::from_ref(&root)),
        Some(ios_dir)
    );

    // 旧版 DDI 在 16.7.x 上应自动回退匹配同 major 下最高的 16.4 目录
    let legacy_16_4 = root.join("DeviceSupport/16.4 (20E247)");
    let legacy_16_2 = root.join("DeviceSupport/16.2");
    std::fs::create_dir_all(&legacy_16_4).unwrap();
    std::fs::create_dir_all(&legacy_16_2).unwrap();
    std::fs::write(legacy_16_4.join("DeveloperDiskImage.dmg"), b"dmg164").unwrap();
    std::fs::write(
        legacy_16_4.join("DeveloperDiskImage.dmg.signature"),
        b"sig164",
    )
    .unwrap();
    std::fs::write(legacy_16_2.join("DeveloperDiskImage.dmg"), b"dmg162").unwrap();
    std::fs::write(
        legacy_16_2.join("DeveloperDiskImage.dmg.signature"),
        b"sig162",
    )
    .unwrap();
    assert_eq!(
        discover_local_legacy_ddi_in(std::slice::from_ref(&root), 16, 7),
        Some((
            legacy_16_4.join("DeveloperDiskImage.dmg"),
            legacy_16_4.join("DeveloperDiskImage.dmg.signature")
        ))
    );

    // 深度 5 嵌套解压目录仍应被扫描发现
    let deep_root = make_temp_dir("deep_five");
    let deep_dir = deep_root.join(
        "repo-main/DeveloperDiskImages/PersonalizedImages/Xcode_iOS_DDI_Personalized/Restore",
    );
    std::fs::create_dir_all(&deep_dir).unwrap();
    std::fs::write(deep_dir.join("Image.dmg"), b"dmg").unwrap();
    std::fs::write(deep_dir.join("Image.dmg.trustcache"), b"tc").unwrap();
    std::fs::write(deep_dir.join("BuildManifest.plist"), b"plist").unwrap();
    assert_eq!(
        discover_local_personalized_ddi_in(std::slice::from_ref(&deep_root)),
        Some(PersonalizedDdiPaths {
            image: deep_dir.join("Image.dmg"),
            trustcache: deep_dir.join("Image.dmg.trustcache"),
            build_manifest: deep_dir.join("BuildManifest.plist"),
        })
    );

    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&deep_root);
}

#[test]
fn cryptex_rejects_corrupt_plist_and_legacy_skips_non_ios() {
    let root = make_temp_dir("corrupt_and_legacy");
    let corrupt = root.join("iOS_DDI/Restore");
    std::fs::create_dir_all(&corrupt).unwrap();
    // 包含关键字但 XML 损坏，必须返回 false 避免阻断后续目录
    std::fs::write(
        corrupt.join("BuildManifest.plist"),
        b"not plist Cryptex1,GenericDmg",
    )
    .unwrap();
    assert!(!is_cryptex_ddi_dir(&corrupt));

    // Legacy DDI 必须跳过 watchOS / tvOS 目录
    let watch_dir = root.join("watchOS/16.4");
    std::fs::create_dir_all(&watch_dir).unwrap();
    std::fs::write(watch_dir.join("DeveloperDiskImage.dmg"), b"w").unwrap();
    std::fs::write(watch_dir.join("DeveloperDiskImage.dmg.signature"), b"s").unwrap();
    assert_eq!(
        discover_local_legacy_ddi_in(std::slice::from_ref(&root), 16, 4),
        None
    );

    let ios_dir = root.join("DeviceSupport/16.4 (20E247)");
    std::fs::create_dir_all(&ios_dir).unwrap();
    std::fs::write(ios_dir.join("DeveloperDiskImage.dmg"), b"i").unwrap();
    std::fs::write(ios_dir.join("DeveloperDiskImage.dmg.signature"), b"s").unwrap();
    assert_eq!(
        discover_local_legacy_ddi_in(std::slice::from_ref(&root), 16, 4),
        Some((
            ios_dir.join("DeveloperDiskImage.dmg"),
            ios_dir.join("DeveloperDiskImage.dmg.signature"),
        ))
    );

    #[cfg(unix)]
    {
        let target = root.join("secret.txt");
        std::fs::write(&target, b"secret").unwrap();
        let link = ios_dir.join("escape.dmg");
        let _ = std::os::unix::fs::symlink(&target, &link);
        assert!(resolve_manifest_rel_path(&ios_dir, "escape.dmg").is_none());
    }

    let _ = std::fs::remove_dir_all(&root);
}
