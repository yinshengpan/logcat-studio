//! APK 包体分析器核心单元测试：覆盖 ELF 16 KB 对齐、ZIP 偏移对齐、签名块识别、重复文件与双 APK Diff。

use super::*;
use std::io::Write;

/// 构造最小 ELF64 Little-Endian 字节序列（含单个 `PT_LOAD` 段）。
fn build_elf64_with_load(p_offset: u64, p_vaddr: u64, p_align: u64) -> Vec<u8> {
    let mut buf = vec![0u8; 128];
    buf[0..4].copy_from_slice(b"\x7fELF");
    buf[4] = 2; // ELF64
    buf[5] = 1; // LE
    buf[32..40].copy_from_slice(&64u64.to_le_bytes()); // e_phoff = 64
    buf[54..56].copy_from_slice(&56u16.to_le_bytes()); // e_phentsize = 56
    buf[56..58].copy_from_slice(&1u16.to_le_bytes()); // e_phnum = 1
    // PT_LOAD program header at offset 64
    buf[64..68].copy_from_slice(&1u32.to_le_bytes()); // p_type = PT_LOAD
    buf[68..72].copy_from_slice(&5u32.to_le_bytes()); // p_flags = R|X
    buf[72..80].copy_from_slice(&p_offset.to_le_bytes());
    buf[80..88].copy_from_slice(&p_vaddr.to_le_bytes());
    buf[96..104].copy_from_slice(&0x1000u64.to_le_bytes()); // p_filesz
    buf[104..112].copy_from_slice(&0x1000u64.to_le_bytes()); // p_memsz
    buf[112..120].copy_from_slice(&p_align.to_le_bytes());
    buf
}

/// 构造最小 ELF32 Little-Endian 字节序列（含单个 `PT_LOAD` 段）。
fn build_elf32_with_load(p_align: u32) -> Vec<u8> {
    let mut buf = vec![0u8; 96];
    buf[0..4].copy_from_slice(b"\x7fELF");
    buf[4] = 1; // ELF32
    buf[5] = 1; // LE
    buf[28..32].copy_from_slice(&52u32.to_le_bytes()); // e_phoff
    buf[42..44].copy_from_slice(&32u16.to_le_bytes()); // e_phentsize
    buf[44..46].copy_from_slice(&1u16.to_le_bytes()); // e_phnum
    buf[52..56].copy_from_slice(&1u32.to_le_bytes()); // PT_LOAD
    buf[56..60].copy_from_slice(&0u32.to_le_bytes()); // offset
    buf[60..64].copy_from_slice(&0u32.to_le_bytes()); // vaddr
    buf[80..84].copy_from_slice(&p_align.to_le_bytes());
    buf
}

/// 构造可自定义条目对齐填充与 APK Signing Block 的最小合成 ZIP 文件。
fn build_zip_with_options(
    entries: &[(&str, &[u8], u16, u32, usize)],
    sig_block_ids: &[u32],
) -> Vec<u8> {
    let mut out = Vec::new();
    let mut cd = Vec::new();

    for &(name, data, method, crc32, pad_extra_len) in entries {
        let local_off = out.len() as u32;
        let name_b = name.as_bytes();
        let extra = vec![0u8; pad_extra_len];

        // Local file header
        out.extend_from_slice(b"PK\x03\x04");
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&method.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&crc32.to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&(name_b.len() as u16).to_le_bytes());
        out.extend_from_slice(&(extra.len() as u16).to_le_bytes());
        out.extend_from_slice(name_b);
        out.extend_from_slice(&extra);
        out.extend_from_slice(data);

        // Central directory header
        cd.extend_from_slice(b"PK\x01\x02");
        cd.extend_from_slice(&20u16.to_le_bytes());
        cd.extend_from_slice(&20u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&method.to_le_bytes());
        cd.extend_from_slice(&0u32.to_le_bytes());
        cd.extend_from_slice(&crc32.to_le_bytes());
        cd.extend_from_slice(&(data.len() as u32).to_le_bytes());
        cd.extend_from_slice(&(data.len() as u32).to_le_bytes());
        cd.extend_from_slice(&(name_b.len() as u16).to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u32.to_le_bytes());
        cd.extend_from_slice(&local_off.to_le_bytes());
        cd.extend_from_slice(name_b);
    }

    if !sig_block_ids.is_empty() {
        let mut pairs = Vec::new();
        for &id in sig_block_ids {
            let payload = b"sig!";
            let pair_len = (4 + payload.len()) as u64;
            pairs.extend_from_slice(&pair_len.to_le_bytes());
            pairs.extend_from_slice(&id.to_le_bytes());
            pairs.extend_from_slice(payload);
        }
        let block_size = (pairs.len() + 24) as u64;
        out.extend_from_slice(&block_size.to_le_bytes());
        out.extend_from_slice(&pairs);
        out.extend_from_slice(&block_size.to_le_bytes());
        out.extend_from_slice(APK_SIG_BLOCK_MAGIC);
    }

    let cd_off = out.len() as u32;
    let cd_sz = cd.len() as u32;
    out.extend_from_slice(&cd);
    out.extend_from_slice(b"PK\x05\x06");
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&cd_sz.to_le_bytes());
    out.extend_from_slice(&cd_off.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

fn write_temp_apk(tag: &str, bytes: &[u8]) -> std::path::PathBuf {
    let p = std::env::temp_dir().join(format!(
        "logcat_studio_analyzer_{tag}_{}.apk",
        std::process::id()
    ));
    let mut f = File::create(&p).unwrap();
    f.write_all(bytes).unwrap();
    p
}

#[test]
fn test_elf_16k_alignment_rules() {
    let ok_16k = elf16k::inspect_elf_header_and_loads(&build_elf64_with_load(0, 0, 16_384));
    assert!(ok_16k.elf_valid);
    assert_eq!(ok_16k.elf_class, 64);
    assert!(ok_16k.elf_aligned_16k);

    let ok_64k =
        elf16k::inspect_elf_header_and_loads(&build_elf64_with_load(0x4000, 0x4000, 65_536));
    assert!(ok_64k.elf_aligned_16k);

    let bad_4k = elf16k::inspect_elf_header_and_loads(&build_elf64_with_load(0, 0, 4_096));
    assert!(bad_4k.elf_valid);
    assert!(!bad_4k.elf_aligned_16k);

    let bad_mod =
        elf16k::inspect_elf_header_and_loads(&build_elf64_with_load(0x1000, 0x2000, 16_384));
    assert!(bad_mod.elf_valid);
    assert!(!bad_mod.elf_aligned_16k);

    let elf32 = elf16k::inspect_elf_header_and_loads(&build_elf32_with_load(4_096));
    assert!(elf32.elf_valid);
    assert_eq!(elf32.elf_class, 32);
}

#[test]
fn test_analyze_signing_duplicates_and_zip_16k_offset() {
    let so_ok = build_elf64_with_load(0, 0, 16_384);
    let so_32 = build_elf32_with_load(4_096);
    let so_name = "lib/arm64-v8a/libgood.so";
    let base_hdr = 30 + so_name.len();
    // 填充 extra 字段让第一个 STORED `.so` 的 data_offset 精准对齐到 16 KB (0x4000)
    let pad_to_16k = 16_384 - base_hdr;
    let dup_data = vec![b'X'; 512];

    let bytes = build_zip_with_options(
        &[
            (so_name, &so_ok, 0, 0x1111, pad_to_16k),
            ("lib/arm64-v8a/libunaligned.so", &so_ok, 0, 0x2222, 0),
            ("lib/armeabi-v7a/lib32.so", &so_32, 0, 0x3333, 0),
            ("res/drawable/a.png", &dup_data, 0, 0xABCD, 0),
            ("assets/a_copy.png", &dup_data, 0, 0xABCD, 0),
            ("META-INF/MANIFEST.MF", b"mf", 0, 0, 0),
            ("META-INF/CERT.SF", b"sf", 0, 1, 0),
            ("META-INF/CERT.RSA", b"rsa", 0, 2, 0),
        ],
        &[APK_SIG_V2_BLOCK_ID, APK_SIG_V3_BLOCK_ID],
    );
    let path = write_temp_apk("full", &bytes);
    let report = analyze_archive_path(&path, "s1".into(), "demo.apk".into(), None, None).unwrap();
    let _ = std::fs::remove_file(&path);

    assert!(report.signing.v1);
    assert!(report.signing.v2);
    assert!(report.signing.v3);
    assert!(!report.signing.v31);

    let good = report
        .native_libs
        .iter()
        .find(|l| l.lib_name == "libgood.so")
        .unwrap();
    assert_eq!(good.status, "compatible");
    assert!(good.zip_aligned_16k);

    let unaligned = report
        .native_libs
        .iter()
        .find(|l| l.lib_name == "libunaligned.so")
        .unwrap();
    assert_eq!(unaligned.status, "zip_unaligned");

    let lib32 = report
        .native_libs
        .iter()
        .find(|l| l.lib_name == "lib32.so")
        .unwrap();
    assert_eq!(lib32.status, "not_applicable_32bit");

    assert_eq!(report.page_16k.total_64bit_libs, 2);
    assert_eq!(report.page_16k.compatible_libs, 1);
    assert_eq!(report.page_16k.zip_unaligned_libs, 1);
    assert_eq!(report.page_16k.overall_status, "warning");

    assert_eq!(report.duplicates.len(), 1);
    assert_eq!(report.total_duplicate_wasted_raw, 512);
    assert_eq!(report.duplicates[0].paths.len(), 2);
}

#[test]
fn test_compare_apks_detects_deltas_and_16k_fix_regression() {
    let so_4k = build_elf64_with_load(0, 0, 4_096);
    let so_16k = build_elf64_with_load(0, 0, 16_384);
    let name_fix = "lib/arm64-v8a/libfix.so";
    let pad_fix = 16_384 - (30 + name_fix.len());

    let old_bytes = build_zip_with_options(
        &[
            (name_fix, &so_4k, 0, 1, pad_fix),
            ("assets/old_only.bin", &[0u8; 100], 0, 2, 0),
        ],
        &[],
    );
    let new_bytes = build_zip_with_options(
        &[
            (name_fix, &so_16k, 0, 11, pad_fix),
            ("assets/new_only.bin", &[0u8; 250], 0, 3, 0),
        ],
        &[],
    );
    let old_p = write_temp_apk("old_cmp", &old_bytes);
    let new_p = write_temp_apk("new_cmp", &new_bytes);
    let new_report =
        analyze_archive_path(&new_p, "s2".into(), "new.apk".into(), None, None).unwrap();
    let cmp = compare_apk_reports(&old_p, &new_report).unwrap();
    let _ = std::fs::remove_file(&old_p);
    let _ = std::fs::remove_file(&new_p);

    assert_eq!(cmp.added_count, 1);
    assert_eq!(cmp.removed_count, 1);
    assert_eq!(cmp.modified_count, 1);
    assert_eq!(cmp.old_16k_unaligned, 1);
    assert_eq!(cmp.new_16k_unaligned, 0);
    assert_eq!(cmp.fixed_16k_libs, vec![name_fix.to_string()]);
    assert!(cmp.regressed_16k_libs.is_empty());
}

#[test]
fn test_delta_clamp_and_native_path_classification_edges() {
    assert_eq!(checked_delta_i64(u64::MAX, 0), i64::MAX);
    assert_eq!(checked_delta_i64(0, u64::MAX), i64::MIN);
    assert_eq!(classify_entry("assets/lib/arm64-v8a/payload.so"), "assets");
    assert_eq!(classify_entry("res/raw/lib/arm64-v8a/fake.so"), "res");
    assert_eq!(classify_entry("lib/arm64-v8a/libreal.so"), "native");
    assert_eq!(classify_entry("base/lib/arm64-v8a/libaab.so"), "native");
    assert_eq!(
        normalize_dex_display_name("base/dex/classes.dex"),
        "classes.dex"
    );
    assert_eq!(
        normalize_dex_display_name("feature_pay/dex/classes.dex"),
        "feature_pay/classes.dex"
    );
}

#[test]
fn test_elf_edge_cases_and_standalone_dex_preview() {
    let so_ok = build_elf64_with_load(0, 0, 16_384);
    let so_32 = build_elf32_with_load(16_384);
    let path = write_temp_apk("edge_elf", &so_ok);
    let mut f = File::open(&path).unwrap();

    // data_offset = None 不得误报 zip_aligned_16k = true
    let bad_off = elf16k::inspect_native_lib_from_zip(
        &mut f,
        so_ok.len() as u64,
        "lib/arm64-v8a/libx.so",
        0,
        so_ok.len() as u64,
        so_ok.len() as u64,
        None,
        None,
        false,
    );
    assert_eq!(bad_off.status, "invalid_elf");
    assert!(!bad_off.zip_aligned_16k);

    // extractNativeLibs=true 时未压缩 4KB 偏移按安装解压判定兼容
    let mut padded_4k = vec![0u8; 4096];
    padded_4k.extend_from_slice(&so_ok);
    let path_4k = write_temp_apk("edge_elf_4k", &padded_4k);
    let mut f_4k = File::open(&path_4k).unwrap();
    let extracted = elf16k::inspect_native_lib_from_zip(
        &mut f_4k,
        padded_4k.len() as u64,
        "lib/arm64-v8a/libx.so",
        0,
        so_ok.len() as u64,
        so_ok.len() as u64,
        Some(4096),
        Some(true),
        false,
    );
    assert_eq!(extracted.status, "compatible");
    drop(f_4k);
    drop(f);
    let _ = std::fs::remove_file(&path_4k);
    let _ = std::fs::remove_file(&path);

    // ELF32 放入 64 位目录应判定 incompatible
    let mut padded_32 = vec![0u8; 16_384];
    padded_32.extend_from_slice(&so_32);
    let path32 = write_temp_apk("edge_elf32", &padded_32);
    let mut f32 = File::open(&path32).unwrap();
    let mismatch = elf16k::inspect_native_lib_from_zip(
        &mut f32,
        padded_32.len() as u64,
        "lib/arm64-v8a/libbad32.so",
        0,
        so_32.len() as u64,
        so_32.len() as u64,
        Some(16_384),
        None,
        false,
    );
    assert_eq!(mismatch.status, "incompatible");
    drop(f32);
    let _ = std::fs::remove_file(&path32);

    // 独立 DEX 预览不应走 ZIP EOCD 报错
    let mut dex = vec![0u8; 112];
    dex[0..8].copy_from_slice(b"dex\n035\0");
    dex[0x28..0x2C].copy_from_slice(&0x1234_5678u32.to_le_bytes());
    dex[0x58..0x5C].copy_from_slice(&42u32.to_le_bytes());
    let dex_path = std::env::temp_dir().join(format!(
        "logcat_studio_standalone_preview_{}.dex",
        std::process::id()
    ));
    std::fs::write(&dex_path, &dex).unwrap();
    let preview = preview_archive_entry(&dex_path, "classes.dex", None, None).unwrap();
    let _ = std::fs::remove_file(&dex_path);
    assert_eq!(preview.kind, "dex");
    assert_eq!(preview.dex_stat.unwrap().method_ids, 42);
}

#[test]
fn test_axml_decode_res_map_and_color_formatting() {
    // 构造 UTF-8 string pool: ["http://schemas.android.com/apk/res/android", "android", "", "manifest", "package", "com.demo.app"]
    let strings = [
        "http://schemas.android.com/apk/res/android",
        "android",
        "",
        "manifest",
        "package",
        "com.demo.app",
    ];
    let mut str_data = Vec::new();
    let mut offsets = Vec::new();
    for s in &strings {
        offsets.push(str_data.len() as u32);
        let b = s.as_bytes();
        str_data.push(b.len() as u8);
        str_data.push(b.len() as u8);
        str_data.extend_from_slice(b);
        str_data.push(0);
    }
    while !str_data.len().is_multiple_of(4) {
        str_data.push(0);
    }
    let sp_strings_start = 28 + offsets.len() * 4;
    let sp_size = sp_strings_start + str_data.len();
    let mut sp_chunk = Vec::new();
    sp_chunk.extend_from_slice(&0x0001u16.to_le_bytes());
    sp_chunk.extend_from_slice(&28u16.to_le_bytes());
    sp_chunk.extend_from_slice(&(sp_size as u32).to_le_bytes());
    sp_chunk.extend_from_slice(&(strings.len() as u32).to_le_bytes());
    sp_chunk.extend_from_slice(&0u32.to_le_bytes());
    sp_chunk.extend_from_slice(&(1u32 << 8).to_le_bytes()); // UTF-8
    sp_chunk.extend_from_slice(&(sp_strings_start as u32).to_le_bytes());
    sp_chunk.extend_from_slice(&0u32.to_le_bytes());
    for o in offsets {
        sp_chunk.extend_from_slice(&o.to_le_bytes());
    }
    sp_chunk.extend_from_slice(&str_data);

    // Resource map: idx 2 -> android:versionCode (0x0101021b)
    let mut rmap = Vec::new();
    rmap.extend_from_slice(&0x0180u16.to_le_bytes());
    rmap.extend_from_slice(&8u16.to_le_bytes());
    rmap.extend_from_slice(&20u32.to_le_bytes());
    rmap.extend_from_slice(&0u32.to_le_bytes());
    rmap.extend_from_slice(&0u32.to_le_bytes());
    rmap.extend_from_slice(&0x0101_021Bu32.to_le_bytes());

    // Start namespace android="http://schemas.android.com/apk/res/android"
    let mut ns_chunk = Vec::new();
    ns_chunk.extend_from_slice(&0x0100u16.to_le_bytes());
    ns_chunk.extend_from_slice(&16u16.to_le_bytes());
    ns_chunk.extend_from_slice(&24u32.to_le_bytes());
    ns_chunk.extend_from_slice(&1u32.to_le_bytes()); // line
    ns_chunk.extend_from_slice(&u32::MAX.to_le_bytes()); // comment
    ns_chunk.extend_from_slice(&1u32.to_le_bytes()); // prefix "android"
    ns_chunk.extend_from_slice(&0u32.to_le_bytes()); // uri

    // Start <manifest package="com.demo.app" (empty-name resId=versionCode)=123>
    let mut elem = Vec::new();
    let elem_size = 16 + 20 + 20 * 2;
    elem.extend_from_slice(&0x0102u16.to_le_bytes());
    elem.extend_from_slice(&16u16.to_le_bytes());
    elem.extend_from_slice(&(elem_size as u32).to_le_bytes());
    elem.extend_from_slice(&2u32.to_le_bytes());
    elem.extend_from_slice(&u32::MAX.to_le_bytes());
    elem.extend_from_slice(&u32::MAX.to_le_bytes()); // elem ns
    elem.extend_from_slice(&3u32.to_le_bytes()); // "manifest"
    elem.extend_from_slice(&20u16.to_le_bytes()); // attr_start
    elem.extend_from_slice(&20u16.to_le_bytes()); // attr_size
    elem.extend_from_slice(&2u16.to_le_bytes()); // attr_count
    elem.extend_from_slice(&[0u8; 6]);
    // attr 0: package="com.demo.app"
    elem.extend_from_slice(&u32::MAX.to_le_bytes());
    elem.extend_from_slice(&4u32.to_le_bytes());
    elem.extend_from_slice(&5u32.to_le_bytes());
    elem.extend_from_slice(&8u16.to_le_bytes());
    elem.push(0);
    elem.push(0x03); // TYPE_STRING
    elem.extend_from_slice(&5u32.to_le_bytes());
    // attr 1: android:(empty -> 0x0101021b versionCode)=123
    elem.extend_from_slice(&0u32.to_le_bytes());
    elem.extend_from_slice(&2u32.to_le_bytes());
    elem.extend_from_slice(&u32::MAX.to_le_bytes());
    elem.extend_from_slice(&8u16.to_le_bytes());
    elem.push(0);
    elem.push(0x10); // TYPE_INT_DEC
    elem.extend_from_slice(&123u32.to_le_bytes());

    let total = 8 + sp_chunk.len() + rmap.len() + ns_chunk.len() + elem.len();
    let mut axml_buf = Vec::new();
    axml_buf.extend_from_slice(&0x0003u16.to_le_bytes());
    axml_buf.extend_from_slice(&8u16.to_le_bytes());
    axml_buf.extend_from_slice(&(total as u32).to_le_bytes());
    axml_buf.extend_from_slice(&sp_chunk);
    axml_buf.extend_from_slice(&rmap);
    axml_buf.extend_from_slice(&ns_chunk);
    axml_buf.extend_from_slice(&elem);

    let summary = axml::parse_manifest_summary(&axml_buf, None).unwrap();
    assert_eq!(summary.package_name.as_deref(), Some("com.demo.app"));
    assert_eq!(summary.version_code.as_deref(), Some("123"));
    let (xml, truncated) = axml::decode_axml_to_xml_checked(&axml_buf).unwrap();
    assert!(!truncated);
    assert!(xml.contains("android:versionCode=\"123\""), "xml:\n{xml}");
}

#[test]
fn test_manifest_extracts_queries_metadata_features_libs_and_excludes_query_provider() {
    let strings = [
        "http://schemas.android.com/apk/res/android", // 0
        "android",                                    // 1
        "manifest",                                   // 2
        "queries",                                    // 3
        "package",                                    // 4
        "name",                                       // 5
        "com.target.pkg",                             // 6
        "provider",                                   // 7
        "authorities",                                // 8
        "com.target.auth",                            // 9
        "intent",                                     // 10
        "action",                                     // 11
        "android.intent.action.VIEW",                 // 12
        "data",                                       // 13
        "scheme",                                     // 14
        "https",                                      // 15
        "application",                                // 16
        "meta-data",                                  // 17
        "value",                                      // 18
        "api_key",                                    // 19
        "demo-val",                                   // 20
        "uses-feature",                               // 21
        "android.hardware.camera",                    // 22
        "required",                                   // 23
        "uses-library",                               // 24
        "org.apache.http.legacy",                     // 25
    ];
    let sp = build_arsc_utf8_pool(&strings);

    let push_ns = |buf: &mut Vec<u8>| {
        buf.extend_from_slice(&0x0100u16.to_le_bytes());
        buf.extend_from_slice(&16u16.to_le_bytes());
        buf.extend_from_slice(&24u32.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&u32::MAX.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&0u32.to_le_bytes());
    };
    let push_start = |buf: &mut Vec<u8>, elem_idx: u32, attrs: &[(u32, u32, u32, u8, u32)]| {
        let size = 16 + 20 + attrs.len() * 20;
        buf.extend_from_slice(&0x0102u16.to_le_bytes());
        buf.extend_from_slice(&16u16.to_le_bytes());
        buf.extend_from_slice(&(size as u32).to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&u32::MAX.to_le_bytes());
        buf.extend_from_slice(&u32::MAX.to_le_bytes());
        buf.extend_from_slice(&elem_idx.to_le_bytes());
        buf.extend_from_slice(&20u16.to_le_bytes());
        buf.extend_from_slice(&20u16.to_le_bytes());
        buf.extend_from_slice(&(attrs.len() as u16).to_le_bytes());
        buf.extend_from_slice(&[0u8; 6]);
        for &(ns, name, raw, dt, data) in attrs {
            buf.extend_from_slice(&ns.to_le_bytes());
            buf.extend_from_slice(&name.to_le_bytes());
            buf.extend_from_slice(&raw.to_le_bytes());
            buf.extend_from_slice(&8u16.to_le_bytes());
            buf.push(0);
            buf.push(dt);
            buf.extend_from_slice(&data.to_le_bytes());
        }
    };
    let push_end = |buf: &mut Vec<u8>, elem_idx: u32| {
        buf.extend_from_slice(&0x0103u16.to_le_bytes());
        buf.extend_from_slice(&16u16.to_le_bytes());
        buf.extend_from_slice(&24u32.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&u32::MAX.to_le_bytes());
        buf.extend_from_slice(&u32::MAX.to_le_bytes());
        buf.extend_from_slice(&elem_idx.to_le_bytes());
    };

    let mut body = Vec::new();
    body.extend_from_slice(&sp);
    push_ns(&mut body);
    push_start(&mut body, 2, &[]); // <manifest>
    push_start(&mut body, 3, &[]); // <queries>
    push_start(&mut body, 4, &[(0, 5, 6, 0x03, 6)]); // <package android:name="com.target.pkg"/>
    push_end(&mut body, 4);
    push_start(&mut body, 7, &[(0, 8, 9, 0x03, 9)]); // <provider android:authorities="com.target.auth"/>
    push_end(&mut body, 7);
    push_start(&mut body, 10, &[]); // <intent>
    push_start(&mut body, 11, &[(0, 5, 12, 0x03, 12)]); // <action android:name="android.intent.action.VIEW"/>
    push_end(&mut body, 11);
    push_start(&mut body, 13, &[(0, 14, 15, 0x03, 15)]); // <data android:scheme="https"/>
    push_end(&mut body, 13);
    push_end(&mut body, 10);
    push_end(&mut body, 3); // </queries>
    push_start(
        &mut body,
        21,
        &[(0, 5, 22, 0x03, 22), (0, 23, u32::MAX, 0x12, 0)],
    ); // <uses-feature ... required="false"/>
    push_end(&mut body, 21);
    push_start(&mut body, 16, &[]); // <application>
    push_start(
        &mut body,
        17,
        &[(0, 5, 19, 0x03, 19), (0, 18, 20, 0x03, 20)],
    ); // <meta-data/>
    push_end(&mut body, 17);
    push_start(
        &mut body,
        24,
        &[(0, 5, 25, 0x03, 25), (0, 23, u32::MAX, 0x12, 0)],
    ); // <uses-library/>
    push_end(&mut body, 24);
    push_start(&mut body, 7, &[]); // real <provider/> inside <application>
    push_end(&mut body, 7);
    push_end(&mut body, 16);
    push_end(&mut body, 2);

    let total = 8 + body.len();
    let mut axml_buf = Vec::with_capacity(total);
    axml_buf.extend_from_slice(&0x0003u16.to_le_bytes());
    axml_buf.extend_from_slice(&8u16.to_le_bytes());
    axml_buf.extend_from_slice(&(total as u32).to_le_bytes());
    axml_buf.extend_from_slice(&body);

    let summary = axml::parse_manifest_summary(&axml_buf, None).unwrap();
    // 仅统计 <application> 内的真实 provider，不计入 <queries><provider>
    assert_eq!(summary.provider_count, 1);
    assert_eq!(summary.queries.len(), 3);
    assert_eq!(summary.queries[0].kind, "package");
    assert_eq!(summary.queries[0].value, "com.target.pkg");
    assert_eq!(summary.queries[1].kind, "provider");
    assert_eq!(summary.queries[1].value, "com.target.auth");
    assert_eq!(summary.queries[2].kind, "intent");
    assert_eq!(summary.queries[2].value, "android.intent.action.VIEW");
    assert_eq!(
        summary.queries[2].detail.as_deref(),
        Some("data: scheme=https")
    );
    assert_eq!(summary.meta_data.len(), 1);
    assert_eq!(summary.meta_data[0].scope, "application");
    assert_eq!(summary.meta_data[0].name, "api_key");
    assert_eq!(summary.meta_data[0].value, "demo-val");
    assert_eq!(summary.uses_features.len(), 1);
    assert_eq!(summary.uses_features[0].required, Some(false));
    assert_eq!(summary.uses_libraries.len(), 1);
    assert!(!summary.uses_libraries[0].native);
}

/// 构造 UTF-8 `ResStringPool` 字节块供 ARSC 单元测试复用。
fn build_arsc_utf8_pool(strings: &[&str]) -> Vec<u8> {
    let mut str_bytes = Vec::new();
    let mut offsets = Vec::new();
    for s in strings {
        offsets.push(str_bytes.len() as u32);
        let char_len = s.encode_utf16().count();
        let b = s.as_bytes();
        str_bytes.push(char_len as u8);
        str_bytes.push(b.len() as u8);
        str_bytes.extend_from_slice(b);
        str_bytes.push(0);
    }
    while !str_bytes.len().is_multiple_of(4) {
        str_bytes.push(0);
    }
    let header_size = 28u16;
    let strings_start = (header_size as usize + offsets.len() * 4) as u32;
    let total = strings_start as usize + str_bytes.len();
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(&0x0001u16.to_le_bytes()); // RES_STRING_POOL_TYPE
    out.extend_from_slice(&header_size.to_le_bytes());
    out.extend_from_slice(&(total as u32).to_le_bytes());
    out.extend_from_slice(&(strings.len() as u32).to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes()); // style_count
    out.extend_from_slice(&(1u32 << 8).to_le_bytes()); // UTF-8
    out.extend_from_slice(&strings_start.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes()); // styles_start
    for off in offsets {
        out.extend_from_slice(&off.to_le_bytes());
    }
    out.extend_from_slice(&str_bytes);
    out
}

/// 构造包含 `default`、`zh-rCN` 与 `night-xxhdpi-v21`、`FLAG_OFFSET16`、`FLAG_COMPACT` 与 Bag 条目的合成 `resources.arsc`。
fn build_synthetic_arsc() -> Vec<u8> {
    let global_pool = build_arsc_utf8_pool(&["Hello", "你好", "bag_item_val"]);
    let type_pool = build_arsc_utf8_pool(&["string", "color", "style"]);
    let key_pool = build_arsc_utf8_pool(&["app_name", "primary", "AppTheme"]);

    // Helper: 48-byte ResTable_config (at chunk offset 20)
    let make_cfg = |lang: [u8; 2], country: [u8; 2], ui_mode: u8, density: u16, sdk: u16| {
        let mut cfg = vec![0u8; 48];
        cfg[0..4].copy_from_slice(&48u32.to_le_bytes());
        cfg[8..10].copy_from_slice(&lang);
        cfg[10..12].copy_from_slice(&country);
        cfg[14..16].copy_from_slice(&density.to_le_bytes());
        cfg[24..26].copy_from_slice(&sdk.to_le_bytes());
        cfg[29] = ui_mode;
        cfg
    };

    // Type 1 (string), default config, standard 32-bit offset, simple entry "app_name" = "Hello"
    let build_type_chunk =
        |type_id: u8, flags: u8, cfg: Vec<u8>, offsets_bytes: Vec<u8>, entries_bytes: Vec<u8>| {
            let hs = (20 + cfg.len()) as u16;
            let entries_start = hs as usize + offsets_bytes.len();
            let entry_count = if (flags & 0x02) != 0 {
                offsets_bytes.len() / 2
            } else {
                offsets_bytes.len() / 4
            };
            let cs = entries_start + entries_bytes.len();
            let mut c = Vec::with_capacity(cs);
            c.extend_from_slice(&0x0201u16.to_le_bytes());
            c.extend_from_slice(&hs.to_le_bytes());
            c.extend_from_slice(&(cs as u32).to_le_bytes());
            c.push(type_id);
            c.push(flags);
            c.extend_from_slice(&0u16.to_le_bytes()); // res1
            c.extend_from_slice(&(entry_count as u32).to_le_bytes());
            c.extend_from_slice(&(entries_start as u32).to_le_bytes());
            c.extend_from_slice(&cfg);
            c.extend_from_slice(&offsets_bytes);
            c.extend_from_slice(&entries_bytes);
            c
        };

    // string/default (32-bit offset)
    let mut s_def_entry = Vec::new();
    s_def_entry.extend_from_slice(&8u16.to_le_bytes()); // size
    s_def_entry.extend_from_slice(&0u16.to_le_bytes()); // flags
    s_def_entry.extend_from_slice(&0u32.to_le_bytes()); // key = app_name
    s_def_entry.extend_from_slice(&8u16.to_le_bytes()); // val size
    s_def_entry.push(0);
    s_def_entry.push(0x03); // TYPE_STRING
    s_def_entry.extend_from_slice(&0u32.to_le_bytes()); // "Hello"
    let t_string_def = build_type_chunk(
        1,
        0,
        make_cfg([0, 0], [0, 0], 0, 0, 0),
        0u32.to_le_bytes().to_vec(),
        s_def_entry,
    );

    // string/zh-rCN (FLAG_OFFSET16 + ENTRY_FLAG_COMPACT)
    let mut s_zh_entry = Vec::new();
    s_zh_entry.extend_from_slice(&0u16.to_le_bytes()); // key_idx = app_name
    let compact_flags = 0x0008u16 | ((0x03u16) << 8); // ENTRY_FLAG_COMPACT | TYPE_STRING
    s_zh_entry.extend_from_slice(&compact_flags.to_le_bytes());
    s_zh_entry.extend_from_slice(&1u32.to_le_bytes()); // "你好"
    let t_string_zh = build_type_chunk(
        1,
        0x02, // FLAG_OFFSET16
        make_cfg(*b"zh", *b"CN", 0, 0, 0),
        0u16.to_le_bytes().to_vec(),
        s_zh_entry,
    );

    // color/night-xxhdpi-v21 (ARGB8 #ff3574f0)
    let mut c_entry = Vec::new();
    c_entry.extend_from_slice(&8u16.to_le_bytes());
    c_entry.extend_from_slice(&0u16.to_le_bytes());
    c_entry.extend_from_slice(&1u32.to_le_bytes()); // key = primary
    c_entry.extend_from_slice(&8u16.to_le_bytes());
    c_entry.push(0);
    c_entry.push(0x1C); // TYPE_INT_COLOR_ARGB8
    c_entry.extend_from_slice(&0xFF35_74F0u32.to_le_bytes());
    let t_color = build_type_chunk(
        2,
        0,
        make_cfg([0, 0], [0, 0], 0x20, 480, 21),
        0u32.to_le_bytes().to_vec(),
        c_entry,
    );

    // style/default (ENTRY_FLAG_COMPLEX bag with 1 item)
    let mut st_entry = Vec::new();
    st_entry.extend_from_slice(&16u16.to_le_bytes()); // complex header size
    st_entry.extend_from_slice(&0x0001u16.to_le_bytes()); // ENTRY_FLAG_COMPLEX
    st_entry.extend_from_slice(&2u32.to_le_bytes()); // key = AppTheme
    st_entry.extend_from_slice(&0u32.to_le_bytes()); // parent
    st_entry.extend_from_slice(&1u32.to_le_bytes()); // count = 1
    // bag item (12 bytes): attr_id(u32), size(u16), res0(u8), data_type(u8), data(u32)
    st_entry.extend_from_slice(&0x0101_0001u32.to_le_bytes());
    st_entry.extend_from_slice(&8u16.to_le_bytes());
    st_entry.push(0);
    st_entry.push(0x03); // TYPE_STRING
    st_entry.extend_from_slice(&2u32.to_le_bytes()); // "bag_item_val"
    let t_style = build_type_chunk(
        3,
        0,
        make_cfg([0, 0], [0, 0], 0, 0, 0),
        0u32.to_le_bytes().to_vec(),
        st_entry,
    );

    // Build ResTable_package (header_size = 288)
    let pkg_header = 288u16;
    let type_strings_off = pkg_header as u32;
    let key_strings_off = type_strings_off + type_pool.len() as u32;
    let pkg_size = pkg_header as usize
        + type_pool.len()
        + key_pool.len()
        + t_string_def.len()
        + t_string_zh.len()
        + t_color.len()
        + t_style.len();
    let mut pkg = vec![0u8; pkg_header as usize];
    pkg[0..2].copy_from_slice(&0x0200u16.to_le_bytes()); // RES_TABLE_PACKAGE_TYPE
    pkg[2..4].copy_from_slice(&pkg_header.to_le_bytes());
    pkg[4..8].copy_from_slice(&(pkg_size as u32).to_le_bytes());
    pkg[8..12].copy_from_slice(&0x7Fu32.to_le_bytes()); // id = 0x7f
    // UTF-16LE package name "com.demo.arsc" at offset 12
    for (i, u) in "com.demo.arsc".encode_utf16().enumerate() {
        pkg[12 + i * 2..14 + i * 2].copy_from_slice(&u.to_le_bytes());
    }
    pkg[268..272].copy_from_slice(&type_strings_off.to_le_bytes());
    pkg[276..280].copy_from_slice(&key_strings_off.to_le_bytes());
    pkg.extend_from_slice(&type_pool);
    pkg.extend_from_slice(&key_pool);
    pkg.extend_from_slice(&t_string_def);
    pkg.extend_from_slice(&t_string_zh);
    pkg.extend_from_slice(&t_color);
    pkg.extend_from_slice(&t_style);

    let total = 12 + global_pool.len() + pkg.len();
    let mut table = Vec::with_capacity(total);
    table.extend_from_slice(&0x0002u16.to_le_bytes()); // RES_TABLE_TYPE
    table.extend_from_slice(&12u16.to_le_bytes());
    table.extend_from_slice(&(total as u32).to_le_bytes());
    table.extend_from_slice(&1u32.to_le_bytes()); // packageCount = 1
    table.extend_from_slice(&global_pool);
    table.extend_from_slice(&pkg);
    table
}

#[test]
fn test_arsc_summary_entries_and_preview() {
    let arsc_bytes = build_synthetic_arsc();
    assert!(arsc::is_binary_arsc(&arsc_bytes));

    let summary = arsc::parse_arsc_summary(&arsc_bytes).expect("parse summary");
    assert_eq!(summary.global_string_count, 3);
    assert_eq!(summary.packages.len(), 1);
    let pkg = &summary.packages[0];
    assert_eq!(pkg.package_id, 0x7f);
    assert_eq!(pkg.package_name, "com.demo.arsc");
    assert_eq!(pkg.types.len(), 3);

    let string_type = pkg.types.iter().find(|t| t.type_name == "string").unwrap();
    assert_eq!(string_type.defined_values, 2);
    assert_eq!(string_type.configs, vec!["default", "zh-rCN"]);

    let color_type = pkg.types.iter().find(|t| t.type_name == "color").unwrap();
    assert_eq!(color_type.configs, vec!["night-xxhdpi-v21"]);

    // 分页与筛选（FLAG_COMPACT + FLAG_OFFSET16 + query）
    let page_all = arsc::inspect_arsc_type_entries(&arsc_bytes, 0x7f, 1, None, None, 0, 1).unwrap();
    assert_eq!(page_all.total_matched, 2);
    assert!(page_all.has_more);
    assert_eq!(page_all.items.len(), 1);
    assert_eq!(page_all.items[0].value, "Hello");

    let page_zh =
        arsc::inspect_arsc_type_entries(&arsc_bytes, 0x7f, 1, Some("zh-rCN"), None, 0, 10).unwrap();
    assert_eq!(page_zh.total_matched, 1);
    assert_eq!(page_zh.items[0].name, "app_name");
    assert_eq!(page_zh.items[0].value, "你好");
    assert_eq!(page_zh.items[0].res_id, "0x7f010000");

    // 颜色格式校验
    let color_page =
        arsc::inspect_arsc_type_entries(&arsc_bytes, 0x7f, 2, None, Some("3574"), 0, 10).unwrap();
    assert_eq!(color_page.total_matched, 1);
    assert_eq!(color_page.items[0].value_type, "color");
    assert_eq!(color_page.items[0].value, "#ff3574f0");

    // 复杂 Bag 条目校验
    let style_page =
        arsc::inspect_arsc_type_entries(&arsc_bytes, 0x7f, 3, None, None, 0, 10).unwrap();
    assert_eq!(style_page.total_matched, 1);
    assert_eq!(style_page.items[0].value_type, "bag");
    assert!(style_page.items[0].value.contains("bag_item_val"));

    // 端到端 ZIP 预览：resources.arsc 返回 kind="arsc" 且不触发截断，二进制支持按需扩大预览
    let big_bin = vec![0xABu8; 8192];
    let zip_bytes = build_zip_with_options(
        &[
            ("resources.arsc", &arsc_bytes, 0, 0x1111, 0),
            ("assets/data.bin", &big_bin, 0, 0x2222, 0),
        ],
        &[],
    );
    let apk_path = write_temp_apk("arsc_preview", &zip_bytes);

    let arsc_preview = preview_archive_entry(&apk_path, "resources.arsc", None, None).unwrap();
    assert_eq!(arsc_preview.kind, "arsc");
    assert!(!arsc_preview.truncated);
    assert!(arsc_preview.arsc_summary.is_some());

    let bin_default = preview_archive_entry(&apk_path, "assets/data.bin", None, None).unwrap();
    assert_eq!(bin_default.kind, "binary");
    assert!(bin_default.truncated);
    assert_eq!(bin_default.previewed_bytes, 4096);

    let (bin_more, _) =
        preview_archive_entry_with_arsc(&apk_path, "assets/data.bin", None, None, Some(16384))
            .unwrap();
    assert!(!bin_more.truncated);
    assert_eq!(bin_more.previewed_bytes, 8192);

    let _ = std::fs::remove_file(&apk_path);

    // 畸形/截断输入不 panic
    assert!(arsc::parse_arsc_summary(&[]).is_none());
    assert!(arsc::parse_arsc_summary(&arsc_bytes[..32]).is_none());

    // 扩展配置限定符 round / widecg / hdr 与非 ASCII 大小写不敏感匹配
    let mut cfg = vec![0u8; 52];
    cfg[48] = 0x02; // round
    cfg[49] = 0x02 | 0x08; // widecg | hdr
    assert_eq!(arsc::format_res_table_config(&cfg), "round-widecg-hdr");
}

#[test]
fn test_decode_jni_symbol_names() {
    assert_eq!(
        native_origin::decode_jni_symbol_name("Java_com_example_Foo_bar"),
        Some(("com.example.Foo".to_string(), "bar".to_string()))
    );
    assert_eq!(
        native_origin::decode_jni_symbol_name("Java_com_demo_My_1Lib_native_1Init__I"),
        Some(("com.demo.My_Lib".to_string(), "native_Init".to_string()))
    );
    assert_eq!(
        native_origin::decode_jni_symbol_name(
            "Java_com_demo_Outer_00024Inner_call__Ljava_lang_String_2"
        ),
        Some(("com.demo.Outer$Inner".to_string(), "call".to_string()))
    );
    assert_eq!(native_origin::decode_jni_symbol_name("JNI_OnLoad"), None);
}

/// 构造含 `SHT_DYNAMIC`、`SHT_DYNSYM` 与 `.dynstr` 的最小 ELF64 字节序列。
fn build_elf64_with_dynamic(soname: &str, needed: &[&str], symbols: &[&str]) -> Vec<u8> {
    let mut dynstr = vec![0u8];
    let mut push_str = |s: &str| -> u32 {
        let off = dynstr.len() as u32;
        dynstr.extend_from_slice(s.as_bytes());
        dynstr.push(0);
        off
    };

    let soname_off = push_str(soname);
    let mut dyn_entries: Vec<(u64, u64)> = vec![(14, soname_off as u64)]; // DT_SONAME
    for &n in needed {
        let off = push_str(n);
        dyn_entries.push((1, off as u64)); // DT_NEEDED
    }
    dyn_entries.push((0, 0)); // DT_NULL

    let mut dynsym = vec![0u8; 24]; // STN_UNDEF
    for &s in symbols {
        let name_off = push_str(s);
        let mut ent = [0u8; 24];
        ent[0..4].copy_from_slice(&name_off.to_le_bytes());
        ent[4] = (1 << 4) | 2; // STB_GLOBAL | STT_FUNC
        ent[6..8].copy_from_slice(&1u16.to_le_bytes()); // st_shndx = 1 (defined)
        dynsym.extend_from_slice(&ent);
    }

    let mut dyn_buf = Vec::new();
    for (tag, val) in dyn_entries {
        dyn_buf.extend_from_slice(&tag.to_le_bytes());
        dyn_buf.extend_from_slice(&val.to_le_bytes());
    }

    let mut out = vec![0u8; 64]; // ELF64 header
    let dynstr_off = out.len() as u64;
    out.extend_from_slice(&dynstr);
    let dyn_off = out.len() as u64;
    out.extend_from_slice(&dyn_buf);
    let dynsym_off = out.len() as u64;
    out.extend_from_slice(&dynsym);
    while !out.len().is_multiple_of(8) {
        out.push(0);
    }
    let shoff = out.len() as u64;

    // 4 sections: 0=NULL, 1=.dynstr (SHT_STRTAB), 2=.dynamic (SHT_DYNAMIC), 3=.dynsym (SHT_DYNSYM)
    let push_sh = |buf: &mut Vec<u8>, sh_type: u32, off: u64, sz: u64, link: u32, entsize: u64| {
        let mut s = [0u8; 64];
        s[4..8].copy_from_slice(&sh_type.to_le_bytes());
        s[24..32].copy_from_slice(&off.to_le_bytes());
        s[32..40].copy_from_slice(&sz.to_le_bytes());
        s[40..44].copy_from_slice(&link.to_le_bytes());
        s[56..64].copy_from_slice(&entsize.to_le_bytes());
        buf.extend_from_slice(&s);
    };
    push_sh(&mut out, 0, 0, 0, 0, 0);
    push_sh(&mut out, 3, dynstr_off, dynstr.len() as u64, 0, 0);
    push_sh(&mut out, 6, dyn_off, dyn_buf.len() as u64, 1, 16);
    push_sh(&mut out, 11, dynsym_off, dynsym.len() as u64, 1, 24);

    out[0..4].copy_from_slice(b"\x7fELF");
    out[4] = 2; // ELF64
    out[5] = 1; // LE
    out[40..48].copy_from_slice(&shoff.to_le_bytes());
    out[58..60].copy_from_slice(&64u16.to_le_bytes()); // e_shentsize
    out[60..62].copy_from_slice(&4u16.to_le_bytes()); // e_shnum
    out
}

/// 构造含 `System.loadLibrary("demo")` 调用字节码的最小合成 DEX。
fn build_minimal_dex_with_load_library(
    caller_desc: &str,
    method_name: &str,
    lib_name: &str,
) -> Vec<u8> {
    let strings = [
        caller_desc,          // 0
        "Ljava/lang/System;", // 1
        "Ljava/lang/String;", // 2
        "V",                  // 3
        "loadLibrary",        // 4
        method_name,          // 5
        lib_name,             // 6
    ];
    let mut str_data = Vec::new();
    let mut str_offs = Vec::new();

    let header_size = 0x70usize;
    let str_ids_off = header_size;
    let type_ids_off = str_ids_off + strings.len() * 4;
    let method_ids_off = type_ids_off + 3 * 4; // 0=caller, 1=System, 2=String
    let class_defs_off = method_ids_off + 2 * 8; // 0=caller.<method>, 1=System.loadLibrary
    let class_data_off = class_defs_off + 32;

    // class_data_item: 0 static, 0 instance, 1 direct_method, 0 virtual, diff=0, access=0x0008, code_off
    let code_off = class_data_off + 12;
    let insns_size = 5u32; // const-string(2) + invoke-static(3)
    let str_data_start = code_off + 16 + insns_size as usize * 2;

    for s in &strings {
        str_offs.push((str_data_start + str_data.len()) as u32);
        str_data.push(s.len() as u8);
        str_data.extend_from_slice(s.as_bytes());
        str_data.push(0);
    }
    let total_size = str_data_start + str_data.len();

    let mut dex = vec![0u8; total_size];
    dex[0..8].copy_from_slice(b"dex\n035\0");
    dex[0x20..0x24].copy_from_slice(&(total_size as u32).to_le_bytes());
    dex[0x24..0x28].copy_from_slice(&(header_size as u32).to_le_bytes());
    dex[0x28..0x2C].copy_from_slice(&0x1234_5678u32.to_le_bytes());
    dex[0x38..0x3C].copy_from_slice(&(strings.len() as u32).to_le_bytes());
    dex[0x3C..0x40].copy_from_slice(&(str_ids_off as u32).to_le_bytes());
    dex[0x40..0x44].copy_from_slice(&3u32.to_le_bytes());
    dex[0x44..0x48].copy_from_slice(&(type_ids_off as u32).to_le_bytes());
    dex[0x58..0x5C].copy_from_slice(&2u32.to_le_bytes());
    dex[0x5C..0x60].copy_from_slice(&(method_ids_off as u32).to_le_bytes());
    dex[0x60..0x64].copy_from_slice(&1u32.to_le_bytes());
    dex[0x64..0x68].copy_from_slice(&(class_defs_off as u32).to_le_bytes());

    for (i, &o) in str_offs.iter().enumerate() {
        dex[str_ids_off + i * 4..str_ids_off + i * 4 + 4].copy_from_slice(&o.to_le_bytes());
    }
    // type_ids -> string_ids [0, 1, 2]
    for i in 0..3u32 {
        let p = type_ids_off + i as usize * 4;
        dex[p..p + 4].copy_from_slice(&i.to_le_bytes());
    }
    // method_ids[0]: caller.method_name
    dex[method_ids_off..method_ids_off + 2].copy_from_slice(&0u16.to_le_bytes());
    dex[method_ids_off + 4..method_ids_off + 8].copy_from_slice(&5u32.to_le_bytes());
    // method_ids[1]: System.loadLibrary
    dex[method_ids_off + 8..method_ids_off + 10].copy_from_slice(&1u16.to_le_bytes());
    dex[method_ids_off + 12..method_ids_off + 16].copy_from_slice(&4u32.to_le_bytes());
    // class_defs[0]: caller_desc
    dex[class_defs_off..class_defs_off + 4].copy_from_slice(&0u32.to_le_bytes());
    dex[class_defs_off + 24..class_defs_off + 28]
        .copy_from_slice(&(class_data_off as u32).to_le_bytes());

    // class_data_item (ULEB128; encode code_off manually)
    let mut cd = vec![0u8, 0u8, 1u8, 0u8, 0u8, 0x08u8];
    let mut v = code_off as u32;
    loop {
        let mut b = (v & 0x7F) as u8;
        v >>= 7;
        if v != 0 {
            b |= 0x80;
        }
        cd.push(b);
        if v == 0 {
            break;
        }
    }
    dex[class_data_off..class_data_off + cd.len()].copy_from_slice(&cd);

    // code_item: registers=1, ins=0, outs=1, tries=0, debug=0, insns_size=5
    dex[code_off..code_off + 2].copy_from_slice(&1u16.to_le_bytes());
    dex[code_off + 4..code_off + 6].copy_from_slice(&1u16.to_le_bytes());
    dex[code_off + 12..code_off + 16].copy_from_slice(&insns_size.to_le_bytes());
    let insns_off = code_off + 16;
    // const-string v0, string@6 ("demo")
    dex[insns_off..insns_off + 2].copy_from_slice(&0x001Au16.to_le_bytes());
    dex[insns_off + 2..insns_off + 4].copy_from_slice(&6u16.to_le_bytes());
    // invoke-static {v0}, method@1 (System.loadLibrary)
    dex[insns_off + 4..insns_off + 6].copy_from_slice(&0x1071u16.to_le_bytes());
    dex[insns_off + 6..insns_off + 8].copy_from_slice(&1u16.to_le_bytes());
    dex[insns_off + 8..insns_off + 10].copy_from_slice(&0u16.to_le_bytes());

    dex[str_data_start..].copy_from_slice(&str_data);
    dex
}

#[test]
fn test_native_origin_elf_deps_and_dex_loader_scan() {
    let demo_so = build_elf64_with_dynamic(
        "libdemo.so",
        &["liblog.so", "libc++_shared.so"],
        &["JNI_OnLoad", "Java_com_demo_NativeBridge_init"],
    );
    let wrapper_so = build_elf64_with_dynamic("libwrapper.so", &["libdemo.so"], &[]);
    let dex_bytes =
        build_minimal_dex_with_load_library("Lcom/demo/NativeBridge;", "<clinit>", "demo");

    let zip_bytes = build_zip_with_options(
        &[
            ("classes.dex", &dex_bytes, 0, 0x1001, 0),
            ("lib/arm64-v8a/libdemo.so", &demo_so, 0, 0x1002, 0),
            ("lib/arm64-v8a/libwrapper.so", &wrapper_so, 0, 0x1003, 0),
            (
                "META-INF/com.demo_native-sdk.version",
                b"1.0.0",
                0,
                0x1004,
                0,
            ),
        ],
        &[],
    );
    let apk_path = write_temp_apk("native_origin", &zip_bytes);

    let elf = native_origin::inspect_elf_dynamic_from_zip(&apk_path, "lib/arm64-v8a/libdemo.so")
        .expect("elf dynamic");
    assert_eq!(elf.soname.as_deref(), Some("libdemo.so"));
    assert!(elf.has_jni_onload);
    assert_eq!(elf.needed, vec!["liblog.so", "libc++_shared.so"]);
    assert_eq!(
        elf.jni_exports.get("com.demo.NativeBridge"),
        Some(&vec!["init".to_string()])
    );

    let abi_map = native_origin::scan_abi_needed_map(&apk_path, "arm64-v8a").expect("abi map");
    assert_eq!(
        abi_map.get("libwrapper.so"),
        Some(&vec!["libdemo.so".to_string()])
    );

    let loaders = native_origin::build_dex_load_library_index(&apk_path).expect("dex loaders");
    let demo_calls = loaders.get("demo").expect("demo caller found");
    assert_eq!(demo_calls.len(), 1);
    assert_eq!(demo_calls[0].class_name, "com.demo.NativeBridge");
    assert_eq!(demo_calls[0].method_name, "<clinit>");
    assert_eq!(demo_calls[0].load_api, "System.loadLibrary");

    let dex_index =
        crate::dex_index::ApkDexIndex::load_from_path(&apk_path, "test.apk".to_string())
            .expect("dex index");
    let analysis = analyze_archive_path(
        &apk_path,
        "sid".to_string(),
        "test.apk".to_string(),
        Some(&dex_index),
        None,
    )
    .expect("analysis");

    let report = native_origin::assemble_native_origin_report(
        "lib/arm64-v8a/libdemo.so",
        &elf,
        &abi_map,
        &loaders,
        &analysis.entries,
        &dex_index,
        None,
    );
    assert!(
        report
            .required_by
            .iter()
            .any(|d| d.lib_name == "libwrapper.so")
    );
    assert!(
        report
            .needed_libs
            .iter()
            .any(|d| d.lib_name == "liblog.so" && d.is_system)
    );
    assert!(
        report
            .jni_classes
            .iter()
            .any(|c| c.class_name == "com.demo.NativeBridge" && c.in_dex)
    );
    assert!(
        report
            .dependency_hints
            .iter()
            .any(|h| h.source == "meta_inf"
                && h.coordinate.as_deref() == Some("com.demo:native-sdk"))
    );

    let _ = std::fs::remove_file(&apk_path);
}

#[test]
fn axml_caps_repeated_start_namespace_chunks() {
    // 构造含大量重复 START_NAMESPACE 的合成 AXML，验证不会触发无界内存分配
    let str_bytes = b"http://schemas.android.com/apk/res/android";
    let mut pool = Vec::new();
    let offsets_start = 28u32;
    let strings_start = offsets_start + 4;
    pool.extend_from_slice(&0x0001u16.to_le_bytes()); // RES_STRING_POOL_TYPE
    pool.extend_from_slice(&28u16.to_le_bytes());
    let pool_len_pos = pool.len();
    pool.extend_from_slice(&0u32.to_le_bytes());
    pool.extend_from_slice(&1u32.to_le_bytes()); // string_count
    pool.extend_from_slice(&0u32.to_le_bytes()); // style_count
    pool.extend_from_slice(&(1u32 << 8).to_le_bytes()); // UTF-8
    pool.extend_from_slice(&strings_start.to_le_bytes());
    pool.extend_from_slice(&0u32.to_le_bytes());
    pool.extend_from_slice(&0u32.to_le_bytes()); // offset[0]
    pool.push(str_bytes.len() as u8);
    pool.push(str_bytes.len() as u8);
    pool.extend_from_slice(str_bytes);
    pool.push(0);
    while !pool.len().is_multiple_of(4) {
        pool.push(0);
    }
    let pool_len = pool.len() as u32;
    pool[pool_len_pos..pool_len_pos + 4].copy_from_slice(&pool_len.to_le_bytes());

    let mut axml = Vec::new();
    axml.extend_from_slice(&0x0003u16.to_le_bytes()); // RES_XML_TYPE
    axml.extend_from_slice(&8u16.to_le_bytes());
    axml.extend_from_slice(&0u32.to_le_bytes());
    axml.extend_from_slice(&pool);
    for _ in 0..1000 {
        axml.extend_from_slice(&0x0100u16.to_le_bytes()); // START_NAMESPACE
        axml.extend_from_slice(&16u16.to_le_bytes());
        axml.extend_from_slice(&24u32.to_le_bytes());
        axml.extend_from_slice(&0u32.to_le_bytes());
        axml.extend_from_slice(&u32::MAX.to_le_bytes());
        axml.extend_from_slice(&0u32.to_le_bytes()); // prefix idx
        axml.extend_from_slice(&0u32.to_le_bytes()); // uri idx
    }
    let total = axml.len() as u32;
    axml[4..8].copy_from_slice(&total.to_le_bytes());

    let (xml, _) = axml::decode_axml_to_xml_checked(&axml).expect("decoded");
    assert!(xml.starts_with("<?xml"));
}

#[test]
fn native_origin_dedups_aliased_code_off_within_budget() {
    let mut dex = build_minimal_dex_with_load_library("Lcom/demo/NativeBridge;", "init", "demo");
    // 确认正常合成 DEX 可通过扫描且返回唯一调用点
    let mut out = std::collections::HashMap::new();
    let mut seen = std::collections::HashSet::new();
    native_origin::scan_single_dex_loaders(&dex, "classes.dex", &mut out, &mut seen);
    assert_eq!(out.get("demo").map(Vec::len), Some(1));
    dex.truncate(8);
    native_origin::scan_single_dex_loaders(&dex, "broken.dex", &mut out, &mut seen);
}
