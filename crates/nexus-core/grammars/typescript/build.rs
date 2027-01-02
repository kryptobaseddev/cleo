//! Compiles the parsers. They are made from the grammar by `generate.sh`.

fn main() {
    let mut library = cc::Build::new();
    library
        .include("typescript/src")
        .std("c11")
        .flag_if_supported("-Wno-unused-parameter")
        .flag_if_supported("-utf-8");
    for dialect in ["typescript", "tsx"] {
        for file in ["parser.c", "scanner.c"] {
            let path = format!("{dialect}/src/{file}");
            println!("cargo::rerun-if-changed={path}");
            library.file(path);
        }
    }
    println!("cargo::rerun-if-changed=common/scanner.h");
    println!("cargo::rerun-if-changed=typescript/src/tree_sitter/parser.h");
    library.compile("tree-sitter-nexus-typescript");
}
