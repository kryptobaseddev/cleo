// The Python language with the changed scanner beside this file.
//
// The parser stays the one of tree-sitter-python. Its own scanner has the same
// names, so these get others.
#define tree_sitter_python_external_scanner_create nexus_python_scanner_create
#define tree_sitter_python_external_scanner_destroy nexus_python_scanner_destroy
#define tree_sitter_python_external_scanner_scan nexus_python_scanner_scan
#define tree_sitter_python_external_scanner_serialize nexus_python_scanner_serialize
#define tree_sitter_python_external_scanner_deserialize nexus_python_scanner_deserialize

#include "scanner.c"

// Gives a copy of the language that calls this scanner. Call it once.
const void *nexus_python_language(const void *upstream) {
    static TSLanguage language;
    language = *(const TSLanguage *)upstream;
    language.external_scanner.create = tree_sitter_python_external_scanner_create;
    language.external_scanner.destroy = tree_sitter_python_external_scanner_destroy;
    language.external_scanner.scan = tree_sitter_python_external_scanner_scan;
    language.external_scanner.serialize = tree_sitter_python_external_scanner_serialize;
    language.external_scanner.deserialize = tree_sitter_python_external_scanner_deserialize;
    return &language;
}
