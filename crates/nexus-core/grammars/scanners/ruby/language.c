// The Ruby language with the changed scanner beside this file.
//
// The parser stays the one of tree-sitter-ruby. Its own scanner has the same
// names, so these get others.
#define NON_IDENTIFIER_CHARS nexus_ruby_non_identifier_chars
#define tree_sitter_ruby_external_scanner_create nexus_ruby_scanner_create
#define tree_sitter_ruby_external_scanner_destroy nexus_ruby_scanner_destroy
#define tree_sitter_ruby_external_scanner_scan nexus_ruby_scanner_scan
#define tree_sitter_ruby_external_scanner_serialize nexus_ruby_scanner_serialize
#define tree_sitter_ruby_external_scanner_deserialize nexus_ruby_scanner_deserialize

#include "scanner.c"

// Gives a copy of the language that calls this scanner. Call it once.
const void *nexus_ruby_language(const void *upstream) {
    static TSLanguage language;
    language = *(const TSLanguage *)upstream;
    language.external_scanner.create = tree_sitter_ruby_external_scanner_create;
    language.external_scanner.destroy = tree_sitter_ruby_external_scanner_destroy;
    language.external_scanner.scan = tree_sitter_ruby_external_scanner_scan;
    language.external_scanner.serialize = tree_sitter_ruby_external_scanner_serialize;
    language.external_scanner.deserialize = tree_sitter_ruby_external_scanner_deserialize;
    return &language;
}
