//! `dex_index` 单元测试模块。

use super::zip_dex::*;

use super::*;
use crate::retrace::parse_mapping;
use flate2::Compression;
use flate2::write::DeflateEncoder;
use std::io::Write;

fn write_uleb128(out: &mut Vec<u8>, mut val: u32) {
    loop {
        let mut byte = (val & 0x7F) as u8;
        val >>= 7;
        if val != 0 {
            byte |= 0x80;
        }
        out.push(byte);
        if val == 0 {
            break;
        }
    }
}

/// 构造包含单个类（含 1 个静态字段、1 个方法）的合法最小 DEX 字节流供单元测试使用。
fn build_synthetic_dex(class_desc: &str, field_name: &str, method_name: &str) -> Vec<u8> {
    let strings = [
        class_desc.to_string(),
        "Ljava/lang/Object;".to_string(),
        "Ljava/lang/String;".to_string(),
        "V".to_string(),
        field_name.to_string(),
        method_name.to_string(),
        "Main.kt".to_string(),
    ];
    // type_ids: 0=class_desc, 1=Object, 2=String, 3=V
    let type_desc_idxs = [0u32, 1, 2, 3];

    let mut data = vec![0u8; DEX_HEADER_SIZE];
    let string_ids_off = data.len() as u32;
    data.resize(data.len() + strings.len() * 4, 0);

    let type_ids_off = data.len() as u32;
    for &d_idx in &type_desc_idxs {
        data.extend_from_slice(&d_idx.to_le_bytes());
    }

    // proto_ids: 0 -> ()V
    let proto_ids_off = data.len() as u32;
    data.extend_from_slice(&3u32.to_le_bytes()); // shorty_idx
    data.extend_from_slice(&3u32.to_le_bytes()); // return_type_idx = V
    data.extend_from_slice(&0u32.to_le_bytes()); // parameters_off = 0

    // field_ids: 0 -> class.field_name : String
    let field_ids_off = data.len() as u32;
    data.extend_from_slice(&0u16.to_le_bytes()); // class_idx
    data.extend_from_slice(&2u16.to_le_bytes()); // type_idx = String
    data.extend_from_slice(&4u32.to_le_bytes()); // name_idx = field_name

    // method_ids: 0 -> class.method_name()V
    let method_ids_off = data.len() as u32;
    data.extend_from_slice(&0u16.to_le_bytes()); // class_idx
    data.extend_from_slice(&0u16.to_le_bytes()); // proto_idx
    data.extend_from_slice(&5u32.to_le_bytes()); // name_idx = method_name

    // class_defs: 0
    let class_defs_off = data.len() as u32;
    data.resize(data.len() + 32, 0);

    // 写入 string_data 并回填 string_ids
    for (i, s) in strings.iter().enumerate() {
        let off = data.len() as u32;
        write_uleb128(&mut data, s.len() as u32);
        data.extend_from_slice(s.as_bytes());
        data.push(0);
        let slot = string_ids_off as usize + i * 4;
        data[slot..slot + 4].copy_from_slice(&off.to_le_bytes());
    }

    // 写入 class_data
    let class_data_off = data.len() as u32;
    write_uleb128(&mut data, 1); // static_fields_size
    write_uleb128(&mut data, 0); // instance_fields_size
    write_uleb128(&mut data, 0); // direct_methods_size
    write_uleb128(&mut data, 1); // virtual_methods_size
    // static field 0, public static (0x09)
    write_uleb128(&mut data, 0);
    write_uleb128(&mut data, 0x09);
    // virtual method 0, public (0x01), code_off=1
    write_uleb128(&mut data, 0);
    write_uleb128(&mut data, 0x01);
    write_uleb128(&mut data, 1);

    // 回填 class_def
    let cd = class_defs_off as usize;
    data[cd..cd + 4].copy_from_slice(&0u32.to_le_bytes()); // class_idx
    data[cd + 4..cd + 8].copy_from_slice(&0x0001u32.to_le_bytes()); // public
    data[cd + 8..cd + 12].copy_from_slice(&1u32.to_le_bytes()); // superclass = Object
    data[cd + 12..cd + 16].copy_from_slice(&0u32.to_le_bytes()); // interfaces_off
    data[cd + 16..cd + 20].copy_from_slice(&6u32.to_le_bytes()); // source_file = Main.kt
    data[cd + 24..cd + 28].copy_from_slice(&class_data_off.to_le_bytes());

    // 回填 header
    data[0..8].copy_from_slice(b"dex\n039\0");
    let file_size = data.len() as u32;
    data[0x20..0x24].copy_from_slice(&file_size.to_le_bytes());
    data[0x24..0x28].copy_from_slice(&(DEX_HEADER_SIZE as u32).to_le_bytes());
    data[0x28..0x2C].copy_from_slice(&DEX_ENDIAN_CONSTANT.to_le_bytes());
    data[0x38..0x3C].copy_from_slice(&(strings.len() as u32).to_le_bytes());
    data[0x3C..0x40].copy_from_slice(&string_ids_off.to_le_bytes());
    data[0x40..0x44].copy_from_slice(&(type_desc_idxs.len() as u32).to_le_bytes());
    data[0x44..0x48].copy_from_slice(&type_ids_off.to_le_bytes());
    data[0x48..0x4C].copy_from_slice(&1u32.to_le_bytes());
    data[0x4C..0x50].copy_from_slice(&proto_ids_off.to_le_bytes());
    data[0x50..0x54].copy_from_slice(&1u32.to_le_bytes());
    data[0x54..0x58].copy_from_slice(&field_ids_off.to_le_bytes());
    data[0x58..0x5C].copy_from_slice(&1u32.to_le_bytes());
    data[0x5C..0x60].copy_from_slice(&method_ids_off.to_le_bytes());
    data[0x60..0x64].copy_from_slice(&1u32.to_le_bytes());
    data[0x64..0x68].copy_from_slice(&class_defs_off.to_le_bytes());
    data
}

/// 构造包含单或多个文件的最小有效 ZIP（支持 STORED / DEFLATE）。
fn build_synthetic_zip(entries: &[(&str, &[u8], u16)]) -> Vec<u8> {
    let mut zip = Vec::new();
    let mut central = Vec::new();
    for &(name, raw, method) in entries {
        let payload = if method == 8 {
            let mut enc = DeflateEncoder::new(Vec::new(), Compression::default());
            enc.write_all(raw).unwrap();
            enc.finish().unwrap()
        } else {
            raw.to_vec()
        };
        let local_off = zip.len() as u32;
        let name_bytes = name.as_bytes();
        zip.extend_from_slice(b"PK\x03\x04");
        zip.extend_from_slice(&20u16.to_le_bytes()); // version needed
        zip.extend_from_slice(&0u16.to_le_bytes()); // flags
        zip.extend_from_slice(&method.to_le_bytes());
        zip.extend_from_slice(&0u32.to_le_bytes()); // mod time/date
        zip.extend_from_slice(&0u32.to_le_bytes()); // crc32 (unused by indexer)
        zip.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        zip.extend_from_slice(&(raw.len() as u32).to_le_bytes());
        zip.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes()); // extra len
        zip.extend_from_slice(name_bytes);
        zip.extend_from_slice(&payload);

        central.extend_from_slice(b"PK\x01\x02");
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&method.to_le_bytes());
        central.extend_from_slice(&0u32.to_le_bytes());
        central.extend_from_slice(&0u32.to_le_bytes());
        central.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        central.extend_from_slice(&(raw.len() as u32).to_le_bytes());
        central.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u32.to_le_bytes());
        central.extend_from_slice(&local_off.to_le_bytes());
        central.extend_from_slice(name_bytes);
    }
    let cd_off = zip.len() as u32;
    zip.extend_from_slice(&central);
    zip.extend_from_slice(b"PK\x05\x06");
    zip.extend_from_slice(&0u16.to_le_bytes());
    zip.extend_from_slice(&0u16.to_le_bytes());
    zip.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    zip.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    zip.extend_from_slice(&(central.len() as u32).to_le_bytes());
    zip.extend_from_slice(&cd_off.to_le_bytes());
    zip.extend_from_slice(&0u16.to_le_bytes());
    zip
}

#[test]
fn test_descriptor_to_java_type() {
    assert_eq!(
        descriptor_to_java_type("Ljava/lang/String;"),
        "java.lang.String"
    );
    assert_eq!(descriptor_to_java_type("[I"), "int[]");
    assert_eq!(
        descriptor_to_java_type("[[Lcom/demo/Foo$Bar;"),
        "com.demo.Foo$Bar[][]"
    );
    assert_eq!(descriptor_to_java_type("V"), "void");
}

#[test]
fn test_zip_stored_and_deflate_and_aab_dex_extraction() {
    let dex1 = build_synthetic_dex("La/b;", "x", "y");
    let dex2 = build_synthetic_dex("Lcom/demo/Kept;", "TAG", "run");
    let zip_bytes = build_synthetic_zip(&[
        ("classes.dex", &dex1, 0),
        ("base/dex/classes2.dex", &dex2, 8),
    ]);
    let tmp =
        std::env::temp_dir().join(format!("logcat_studio_dex_test_{}.aab", std::process::id()));
    std::fs::write(&tmp, &zip_bytes).unwrap();
    let idx = ApkDexIndex::load_from_path(&tmp, "demo.aab".to_string()).unwrap();
    let _ = std::fs::remove_file(&tmp);

    assert_eq!(idx.dex_count, 2);
    assert_eq!(idx.class_count(), 2);
    assert_eq!(idx.method_count, 2);
    assert_eq!(idx.field_count, 2);

    let mapping = parse_mapping(
        "\
com.demo.Secret -> a.b:
    java.lang.String apiKey -> x
    1:1:void execute():10:10 -> y
",
    );

    // 1. kept
    let d_kept = idx.diagnose_symbol("com.demo.Kept", Some("run"), Some(&mapping));
    assert_eq!(d_kept.status, "kept");
    assert_eq!(d_kept.resolved_dex_class.as_deref(), Some("com.demo.Kept"));

    // 2. obfuscated
    let d_obf = idx.diagnose_symbol("com.demo.Secret", Some("execute"), Some(&mapping));
    assert_eq!(d_obf.status, "obfuscated");
    assert_eq!(d_obf.resolved_dex_class.as_deref(), Some("a.b"));
    assert_eq!(d_obf.matched_members.len(), 1);
    assert!(!d_obf.suggested_keep_rules.is_empty());

    // 3. member_missing
    let d_miss = idx.diagnose_symbol("com.demo.Kept", Some("removedMethod"), Some(&mapping));
    assert_eq!(d_miss.status, "member_missing");
    assert!(!d_miss.suggested_keep_rules.is_empty());

    // 4. stripped
    let d_strip = idx.diagnose_symbol("com.demo.Gone", None, Some(&mapping));
    assert_eq!(d_strip.status, "stripped");
    assert!(d_strip.resolved_dex_class.is_none());
    assert!(!d_strip.suggested_keep_rules.is_empty());

    // detail stub includes mapped original names
    let detail = idx
        .get_class_detail("com.demo.Secret", Some(&mapping))
        .unwrap();
    assert_eq!(detail.class_name, "a.b");
    assert_eq!(detail.mapped_original.as_deref(), Some("com.demo.Secret"));
    assert!(detail.stub_code.contains("// mapped: execute"));
    assert!(detail.stub_code.contains("// mapped: apiKey"));
}

#[test]
fn test_malformed_dex_and_zip_bomb_rejected() {
    let bad =
        std::env::temp_dir().join(format!("logcat_studio_bad_dex_{}.dex", std::process::id()));
    std::fs::write(&bad, b"dex\n039\0short").unwrap();
    assert!(ApkDexIndex::load_from_path(&bad, "bad.dex".into()).is_err());
    let _ = std::fs::remove_file(&bad);

    let entry = ZipDexEntry {
        name: "classes.dex".into(),
        method: 8,
        compressed_size: 16,
        uncompressed_size: MAX_SINGLE_DEX_BYTES + 1,
        local_header_offset: 0,
    };
    let cursor =
        std::env::temp_dir().join(format!("logcat_studio_bomb_{}.apk", std::process::id()));
    std::fs::write(&cursor, [0u8; 64]).unwrap();
    let mut f = File::open(&cursor).unwrap();
    assert!(extract_zip_entry(&mut f, 64, &entry, MAX_SINGLE_DEX_BYTES).is_err());
    let _ = std::fs::remove_file(&cursor);

    // 验证 ZIP 头部谎报小 uncompressed_size 但实际 DEFLATE 解压超限时仍被拒绝
    let inflated = vec![b'A'; 64];
    let mut enc = DeflateEncoder::new(Vec::new(), Compression::default());
    enc.write_all(&inflated).unwrap();
    let compressed = enc.finish().unwrap();
    let name_bytes = b"classes.dex";
    let mut fake_zip = Vec::new();
    fake_zip.extend_from_slice(b"PK\x03\x04");
    fake_zip.extend_from_slice(&20u16.to_le_bytes());
    fake_zip.extend_from_slice(&0u16.to_le_bytes());
    fake_zip.extend_from_slice(&8u16.to_le_bytes());
    fake_zip.extend_from_slice(&0u32.to_le_bytes());
    fake_zip.extend_from_slice(&0u32.to_le_bytes());
    fake_zip.extend_from_slice(&(compressed.len() as u32).to_le_bytes());
    fake_zip.extend_from_slice(&16u32.to_le_bytes()); // 谎报为 16B
    fake_zip.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
    fake_zip.extend_from_slice(&0u16.to_le_bytes());
    fake_zip.extend_from_slice(name_bytes);
    fake_zip.extend_from_slice(&compressed);

    let fake_path =
        std::env::temp_dir().join(format!("logcat_studio_fake_zip_{}.apk", std::process::id()));
    std::fs::write(&fake_path, &fake_zip).unwrap();
    let mut fake_file = File::open(&fake_path).unwrap();
    let fake_entry = ZipDexEntry {
        name: "classes.dex".into(),
        method: 8,
        compressed_size: compressed.len() as u64,
        uncompressed_size: 16,
        local_header_offset: 0,
    };
    assert!(extract_zip_entry(&mut fake_file, fake_zip.len() as u64, &fake_entry, 32).is_err());
    let _ = std::fs::remove_file(&fake_path);
}

#[test]
fn test_kept_class_with_obfuscated_member_and_hide_framework_search() {
    let dex_app = build_synthetic_dex("Lcom/demo/KeptActivity;", "TAG", "run");
    let dex_fw = build_synthetic_dex("Landroidx/core/Activity;", "TAG", "run");
    let zip_bytes =
        build_synthetic_zip(&[("classes.dex", &dex_app, 0), ("classes2.dex", &dex_fw, 0)]);
    let tmp = std::env::temp_dir().join(format!(
        "logcat_studio_dex_member_obf_{}.apk",
        std::process::id()
    ));
    std::fs::write(&tmp, &zip_bytes).unwrap();
    let idx = ApkDexIndex::load_from_path(&tmp, "demo.apk".to_string()).unwrap();
    let _ = std::fs::remove_file(&tmp);

    let mapping = parse_mapping(
        "\
com.demo.KeptActivity -> com.demo.KeptActivity:
    1:1:void secretRun():10:10 -> run
",
    );

    let diag = idx.diagnose_symbol("com.demo.KeptActivity", Some("secretRun"), Some(&mapping));
    assert_eq!(diag.status, "obfuscated");
    assert!(!diag.suggested_keep_rules.is_empty());

    // 勾选隐藏框架类后，普通搜索词仍过滤 androidx.*
    let filtered = idx.search_classes("Activity", None, None, true, false, None, 50);
    assert_eq!(filtered.total_matched, 1);
    assert_eq!(filtered.items[0].class_name, "com.demo.KeptActivity");

    // 显式输入框架包前缀时仍可检索
    let explicit_fw =
        idx.search_classes("androidx.core.Activity", None, None, true, false, None, 50);
    assert_eq!(explicit_fw.total_matched, 1);
    assert_eq!(explicit_fw.items[0].class_name, "androidx.core.Activity");
}

#[test]
fn test_obfuscated_query_keep_rule_uses_original_names_and_dex_sort_and_string_cap() {
    let dex = build_synthetic_dex("La/b;", "x", "y");
    let zip_bytes = build_synthetic_zip(&[("classes.dex", &dex, 0)]);
    let tmp = std::env::temp_dir().join(format!(
        "logcat_studio_dex_keep_orig_{}.apk",
        std::process::id()
    ));
    std::fs::write(&tmp, &zip_bytes).unwrap();
    let idx = ApkDexIndex::load_from_path(&tmp, "demo.apk".to_string()).unwrap();
    let _ = std::fs::remove_file(&tmp);

    let mapping = parse_mapping(
        "\
com.demo.Secret -> a.b:
    1:1:void execute():10:10 -> y
",
    );

    let diag = idx.diagnose_symbol("a.b", Some("y"), Some(&mapping));
    assert_eq!(diag.status, "obfuscated");
    let joined = diag.suggested_keep_rules.join("\n");
    assert!(
        joined.contains("-keep class com.demo.Secret"),
        "got: {joined}"
    );
    assert!(joined.contains("execute"), "got: {joined}");
    assert!(!joined.contains("*** y"), "got: {joined}");

    let mut names = vec!["classes10.dex", "classes2.dex", "classes.dex"];
    names.sort_by(|a, b| dex_entry_sort_key(a).cmp(&dex_entry_sort_key(b)));
    assert_eq!(names, vec!["classes.dex", "classes2.dex", "classes10.dex"]);

    let mut huge = vec![0x80u8, 0x20]; // uleb128 len
    huge.resize(2 + MAX_DEX_STRING_BYTES + 16, b'A');
    huge.push(0);
    assert_eq!(read_dex_string(&huge, 0), None);
}

#[test]
fn test_default_listing_deprioritizes_generated_noise_classes() {
    let d1 = build_synthetic_dex("Lcom/demo/BuildConfig;", "DEBUG", "clinit");
    let d2 = build_synthetic_dex("Lcom/demo/R;", "TAG", "init");
    let d3 = build_synthetic_dex("Lcom/demo/R$id;", "btn", "init");
    let d4 = build_synthetic_dex("Lcom/demo/MainActivity;", "TAG", "onCreate");
    let zip_bytes = build_synthetic_zip(&[
        ("classes.dex", &d1, 0),
        ("classes2.dex", &d2, 0),
        ("classes3.dex", &d3, 0),
        ("classes4.dex", &d4, 0),
    ]);
    let tmp = std::env::temp_dir().join(format!(
        "logcat_studio_dex_noise_{}.apk",
        std::process::id()
    ));
    std::fs::write(&tmp, &zip_bytes).unwrap();
    let idx = ApkDexIndex::load_from_path(&tmp, "demo.apk".to_string()).unwrap();
    let _ = std::fs::remove_file(&tmp);

    let res = idx.search_classes("", None, None, true, false, None, 20);
    let names: Vec<&str> = res.items.iter().map(|c| c.class_name.as_str()).collect();
    assert_eq!(names[0], "com.demo.MainActivity");
    assert!(names.contains(&"com.demo.BuildConfig"));
    assert!(names.contains(&"com.demo.R"));
    assert!(names.contains(&"com.demo.R$id"));

    // 隐藏内部类 ($) 生效，显式包含 $ 时仍可检索
    let no_inner = idx.search_classes("", None, None, true, true, None, 20);
    assert!(no_inner.items.iter().all(|c| !c.simple_name.contains('$')));
    let explicit_inner = idx.search_classes("R$id", None, None, true, true, None, 20);
    assert_eq!(explicit_inner.total_matched, 1);
    assert_eq!(explicit_inner.items[0].class_name, "com.demo.R$id");

    assert!(starts_with_ascii_icase("MainActivity", "main"));
    assert!(!starts_with_ascii_icase("MainActivity", "act"));
    assert!(contains_ascii_icase("MainActivity", "activ"));
}

#[test]
fn test_java_stub_imports_and_clinit_formatting() {
    let cls = IndexedClass {
        class_name: "com.demo.Main".into(),
        simple_name: "Main".into(),
        package_name: "com.demo".into(),
        dex_name: "classes.dex".into(),
        source_file: Some("Main.kt".into()),
        access_flags: 0x0011,
        superclass: Some("java.lang.Object".into()),
        interfaces: vec![],
        fields: vec![],
        methods: vec![],
    };
    let fields = vec![ApkFieldInfo {
        name: "api".into(),
        mapped_name: None,
        field_type: "com.vendor.api.Client[]".into(),
        modifiers: "private static final".into(),
        is_static: true,
    }];
    let methods = vec![
        ApkMethodInfo {
            name: "<clinit>".into(),
            mapped_name: None,
            return_type: "void".into(),
            params: vec![],
            modifiers: "static".into(),
            is_direct: true,
            has_code: true,
        },
        ApkMethodInfo {
            name: "call".into(),
            mapped_name: None,
            return_type: "java.lang.String".into(),
            params: vec!["com.vendor.api.Client".into()],
            modifiers: "public".into(),
            is_direct: false,
            has_code: true,
        },
    ];
    let stub = build_java_stub(&cls, None, &fields, &methods);
    assert!(
        stub.contains("import com.vendor.api.Client;\n"),
        "got:\n{stub}"
    );
    assert!(stub.contains("Client[] api;"), "got:\n{stub}");
    assert!(stub.contains("String call(Client)"), "got:\n{stub}");
    assert!(
        stub.contains("    static { /* bytecode */ }"),
        "got:\n{stub}"
    );
    assert!(!stub.contains("static static"), "got:\n{stub}");
    assert!(!stub.contains("import java.lang.String;"), "got:\n{stub}");
}

#[test]
fn test_diagnose_kept_class_with_obfuscated_member_and_non_ascii_search() {
    let mut by_name = HashMap::new();
    by_name.insert("com.demo.ÜberKept".to_string(), 0);
    let index = ApkDexIndex {
        source_label: "test.apk".into(),
        dex_count: 1,
        method_count: 1,
        field_count: 0,
        classes: vec![IndexedClass {
            class_name: "com.demo.ÜberKept".into(),
            simple_name: "ÜberKept".into(),
            package_name: "com.demo".into(),
            dex_name: "classes.dex".into(),
            source_file: None,
            access_flags: 0x0001,
            superclass: Some("java.lang.Object".into()),
            interfaces: vec![],
            fields: vec![],
            methods: vec![IndexedMethod {
                name: "a".into(),
                return_type: "void".into(),
                params: vec![],
                access_flags: 0x0001,
                is_direct: false,
                has_code: true,
            }],
        }],
        by_name,
        top_packages: vec![],
        dex_files: vec![],
    };

    // 非 ASCII 大写搜索应正确匹配
    let res = index.search_classes("Über", None, None, false, false, None, 10);
    assert_eq!(res.total_matched, 1);

    // 保留类 + 混淆成员：直接查询混淆名 `a` 也应判定为 obfuscated 并还原原名 secretRun
    let map_text = "com.demo.ÜberKept -> com.demo.ÜberKept:\n    void secretRun() -> a\n";
    let tmp = std::env::temp_dir().join(format!(
        "logcat_studio_diag_obf_mem_{}.txt",
        std::process::id()
    ));
    std::fs::write(&tmp, map_text).unwrap();
    let mapping = crate::retrace::index_mapping_file(&tmp, 1024 * 1024).unwrap();

    let diag = index.diagnose_symbol("com.demo.ÜberKept", Some("a"), Some(&mapping));
    let _ = std::fs::remove_file(&tmp);
    assert_eq!(diag.status, "obfuscated");
    assert!(
        diag.suggested_keep_rules
            .iter()
            .any(|r| r.contains("secretRun")),
        "expected keep rule with secretRun, got: {:?}",
        diag.suggested_keep_rules
    );
}
