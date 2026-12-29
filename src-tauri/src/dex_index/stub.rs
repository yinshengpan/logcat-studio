//! DEX 类/字段/方法修饰符格式化与 Java 存根代码生成。

use super::IndexedClass;
use crate::models::{ApkFieldInfo, ApkMethodInfo};
use std::collections::HashMap;

/// 格式化 DEX 类访问修饰符与类型关键字。
pub(super) fn format_class_modifiers(flags: u32) -> String {
    let mut parts = Vec::new();
    if flags & 0x0001 != 0 {
        parts.push("public");
    } else if flags & 0x0002 != 0 {
        parts.push("private");
    } else if flags & 0x0004 != 0 {
        parts.push("protected");
    }
    if flags & 0x0008 != 0 {
        parts.push("static");
    }
    if flags & 0x0010 != 0 && (flags & 0x4000) == 0 {
        parts.push("final");
    }
    if flags & 0x0200 != 0 {
        parts.push(if flags & 0x2000 != 0 {
            "@interface"
        } else {
            "interface"
        });
    } else if flags & 0x4000 != 0 {
        parts.push("enum");
    } else {
        if flags & 0x0400 != 0 {
            parts.push("abstract");
        }
        parts.push("class");
    }
    parts.join(" ")
}

/// 格式化字段访问修饰符。
pub(super) fn format_field_modifiers(flags: u32) -> String {
    let mut parts = Vec::new();
    if flags & 0x0001 != 0 {
        parts.push("public");
    } else if flags & 0x0002 != 0 {
        parts.push("private");
    } else if flags & 0x0004 != 0 {
        parts.push("protected");
    }
    if flags & 0x0008 != 0 {
        parts.push("static");
    }
    if flags & 0x0010 != 0 {
        parts.push("final");
    }
    if flags & 0x0040 != 0 {
        parts.push("volatile");
    }
    if flags & 0x0080 != 0 {
        parts.push("transient");
    }
    parts.join(" ")
}

/// 格式化方法访问修饰符。
pub(super) fn format_method_modifiers(flags: u32) -> String {
    let mut parts = Vec::new();
    if flags & 0x0001 != 0 {
        parts.push("public");
    } else if flags & 0x0002 != 0 {
        parts.push("private");
    } else if flags & 0x0004 != 0 {
        parts.push("protected");
    }
    if flags & 0x0008 != 0 {
        parts.push("static");
    }
    if flags & 0x0010 != 0 {
        parts.push("final");
    }
    if flags & 0x0020 != 0 {
        parts.push("synchronized");
    }
    if flags & 0x0400 != 0 {
        parts.push("abstract");
    }
    if flags & 0x0100 != 0 {
        parts.push("native");
    }
    parts.join(" ")
}

/// 拆分 Java 类型名中的基础类型与末尾数组后缀 `[]`。
pub(super) fn split_array_type(ty: &str) -> (&str, &str) {
    let trimmed = ty.trim_end_matches("[]");
    (trimmed, &ty[trimmed.len()..])
}

/// 依据短名映射表将全限定类型名缩短（保留数组后缀 `[]`）。
pub(super) fn shorten_type(short_map: &HashMap<String, String>, ty: &str) -> String {
    let (base, dims) = split_array_type(ty);
    match short_map.get(base) {
        Some(short) => format!("{short}{dims}"),
        None => ty.to_string(),
    }
}

/// 由纯 Rust 符号表生成可读的 Java 类声明存根（自动生成 `import` 缩短类型名，未安装 `jadx` 时即可清晰核对签名）。
pub(super) fn build_java_stub(
    cls: &IndexedClass,
    mapped_original: Option<&str>,
    fields: &[ApkFieldInfo],
    methods: &[ApkMethodInfo],
) -> String {
    use std::collections::{BTreeSet, HashSet};

    // 收集所有引用到的基础全限定类型名
    let mut referenced: HashSet<&str> = HashSet::new();
    fn record<'a>(set: &mut HashSet<&'a str>, ty: &'a str) {
        let (base, _) = split_array_type(ty);
        if base.contains('.') {
            set.insert(base);
        }
    }
    if let Some(ref sup) = cls.superclass
        && sup.as_ref() != "java.lang.Object"
    {
        record(&mut referenced, sup);
    }
    for iface in &cls.interfaces {
        record(&mut referenced, iface);
    }
    for f in fields {
        record(&mut referenced, &f.field_type);
    }
    for m in methods {
        record(&mut referenced, &m.return_type);
        for p in &m.params {
            record(&mut referenced, p);
        }
    }

    // 统计各简单类名对应的不同全限定类名集合，仅对无冲突类型缩短并生成 import
    let mut by_simple: HashMap<&str, BTreeSet<&str>> = HashMap::new();
    for &fqcn in &referenced {
        if let Some((pkg, simple)) = fqcn.rsplit_once('.') {
            if pkg == "java.lang" || (!cls.package_name.is_empty() && pkg == cls.package_name) {
                continue;
            }
            by_simple.entry(simple).or_default().insert(fqcn);
        }
    }

    let mut short_map: HashMap<String, String> = HashMap::new();
    let mut imported_simples: HashSet<String> = HashSet::new();
    let mut imports: Vec<String> = Vec::new();
    for (simple, fqcns) in by_simple {
        if fqcns.len() == 1
            && simple != cls.simple_name
            && let Some(&fqcn) = fqcns.iter().next()
        {
            imports.push(fqcn.to_string());
            imported_simples.insert(simple.to_string());
            short_map.insert(fqcn.to_string(), simple.to_string());
        }
    }
    imports.sort();

    // java.lang 与同包类型在不冲突时直接缩短，不输出 import
    for &fqcn in &referenced {
        if let Some((pkg, simple)) = fqcn.rsplit_once('.')
            && (pkg == "java.lang" || (!cls.package_name.is_empty() && pkg == cls.package_name))
            && simple != cls.simple_name
            && !imported_simples.contains(simple)
        {
            short_map.insert(fqcn.to_string(), simple.to_string());
        }
    }

    let mut out = String::new();
    if !cls.package_name.is_empty() {
        out.push_str(&format!("package {};\n\n", cls.package_name));
    }
    if !imports.is_empty() {
        for imp in &imports {
            out.push_str(&format!("import {imp};\n"));
        }
        out.push('\n');
    }
    if let Some(orig) = mapped_original
        && orig != cls.class_name
    {
        out.push_str(&format!("// R8 Mapping original class: {orig}\n"));
    }
    if let Some(sf) = &cls.source_file {
        out.push_str(&format!("// Source file: {sf} ({})\n", cls.dex_name));
    } else {
        out.push_str(&format!("// DEX: {}\n", cls.dex_name));
    }
    out.push_str(&format!(
        "{} {}",
        format_class_modifiers(cls.access_flags),
        cls.simple_name
    ));
    if let Some(ref sup) = cls.superclass
        && sup.as_ref() != "java.lang.Object"
    {
        out.push_str(&format!(" extends {}", shorten_type(&short_map, sup)));
    }
    if !cls.interfaces.is_empty() {
        let short_ifaces: Vec<String> = cls
            .interfaces
            .iter()
            .map(|i| shorten_type(&short_map, i.as_ref()))
            .collect();
        out.push_str(&format!(" implements {}", short_ifaces.join(", ")));
    }
    out.push_str(" {\n");

    for f in fields {
        let mut line = String::from("    ");
        if !f.modifiers.is_empty() {
            line.push_str(&f.modifiers);
            line.push(' ');
        }
        line.push_str(&format!(
            "{} {};",
            shorten_type(&short_map, &f.field_type),
            f.name
        ));
        if let Some(ref orig) = f.mapped_name
            && orig != &f.name
        {
            line.push_str(&format!(" // mapped: {orig}"));
        }
        out.push_str(&line);
        out.push('\n');
    }

    if !fields.is_empty() && !methods.is_empty() {
        out.push('\n');
    }

    for m in methods {
        let mut line = String::from("    ");
        let params: Vec<String> = m
            .params
            .iter()
            .map(|p| shorten_type(&short_map, p))
            .collect();
        let params_str = params.join(", ");
        let body = if m.has_code {
            " { /* bytecode */ }"
        } else {
            ";"
        };
        if m.name == "<clinit>" {
            // 静态代码块本身即以 static 开头，避免与 ACC_STATIC 修饰符重复拼出 `static static`
            line.push_str(&format!("static{body}"));
        } else {
            if !m.modifiers.is_empty() {
                line.push_str(&m.modifiers);
                line.push(' ');
            }
            if m.name == "<init>" {
                line.push_str(&format!("{}({params_str}){body}", cls.simple_name));
            } else {
                line.push_str(&format!(
                    "{} {}({params_str}){body}",
                    shorten_type(&short_map, &m.return_type),
                    m.name
                ));
            }
        }
        if let Some(ref orig) = m.mapped_name
            && orig != &m.name
        {
            line.push_str(&format!(" // mapped: {orig}"));
        }
        out.push_str(&line);
        out.push('\n');
    }
    out.push_str("}\n");
    out
}
