//! Compiles the changed scanners. Each has the headers of its own grammar.

fn main() {
    for name in ["python", "ruby"] {
        let mut library = cc::Build::new();
        library
            .include(name)
            .std("c11")
            .flag_if_supported("-Wno-unused-parameter")
            .flag_if_supported("-Wno-unused-value")
            .flag_if_supported("-utf-8")
            .file(format!("{name}/language.c"))
            .compile(&format!("tree-sitter-nexus-{name}"));
        println!("cargo::rerun-if-changed={name}");
    }
    cc::Build::new()
        .std("c11")
        .file("refusal.c")
        .file("bounded.c")
        .includes(std::env::var_os("DEP_TREE_SITTER_INCLUDE"))
        .compile("tree-sitter-nexus-limits");
    for file in ["refusal.c", "bounded.c", "per_thread.h"] {
        println!("cargo::rerun-if-changed={file}");
    }
}
