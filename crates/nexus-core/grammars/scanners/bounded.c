// Runs the parser with a limit for memory and time that it cannot pass.
//
// The parser asks whether it should stop between its steps, and one step can take
// all memory of the machine: at the end of a text that can be read in many ways it
// writes down each way in full. It does not ask whether it got its memory either.
// So the memory comes from here. When the limit is reached, or the time is over,
// the call is left from where it stands, and everything that the parser holds is
// given back. The parser is gone then, and the next text gets a new one.
//
// Only frames of the parser lie between the two places: what it calls in Rust has
// returned before it asks for memory.
#include <setjmp.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <tree_sitter/api.h>

#include "per_thread.h"

// Stands in front of each piece of memory. Its size keeps the alignment.
typedef struct Piece {
    struct Piece *after;
    // The place that leads here: the start of the list or `after` of the piece in
    // front. NULL for a piece that is in no list.
    struct Piece **link;
    size_t size;
    size_t unused;
} Piece;

// A parser with all that it and its tree hold.
typedef struct {
    TSParser *parser;
    Piece *pieces;
} Bounded;

_Static_assert(sizeof(Piece) % (2 * sizeof(void *)) == 0, "a piece must be aligned like its memory");

enum { FINISHED, STOPPED, FULL, UNFIT };

typedef bool (*IsOver)(const void *context);

typedef struct {
    jmp_buf out;
    int why;
    Bounded *bounded;
    ptrdiff_t held;
    ptrdiff_t most;
    IsOver is_over;
    const void *context;
    unsigned calls;
} Run;

// The call that this thread is in. `bounded` is NULL outside of one.
static PER_THREAD Run run;

static void leave(int why) {
    run.why = why;
    longjmp(run.out, 1);
}

static void ask(size_t more) {
    if (!run.bounded) {
        return;
    }
    if (more > (size_t)run.most || run.held > run.most - (ptrdiff_t)more) {
        leave(FULL);
    }
    if (++run.calls % 1024 == 0 && run.is_over(run.context)) {
        leave(STOPPED);
    }
}

static void *list(Piece *piece, size_t size, Piece **link) {
    if (!piece) {
        fprintf(stderr, "no memory for %zu bytes\n", size);
        abort();
    }
    piece->size = size;
    piece->link = link;
    piece->after = NULL;
    if (link) {
        piece->after = *link;
        if (piece->after) {
            piece->after->link = &piece->after;
        }
        *link = piece;
        run.held += (ptrdiff_t)size;
    }
    return piece + 1;
}

static void unlist(Piece *piece) {
    if (!piece->link) {
        return;
    }
    *piece->link = piece->after;
    if (piece->after) {
        piece->after->link = piece->link;
    }
    run.held -= (ptrdiff_t)piece->size;
}

// The list for new pieces, if a parser is at work.
static Piece **list_now(void) { return run.bounded ? &run.bounded->pieces : NULL; }

static size_t with_piece(size_t size) {
    if (size > SIZE_MAX - sizeof(Piece)) {
        fprintf(stderr, "no memory for %zu bytes\n", size);
        abort();
    }
    return size + sizeof(Piece);
}

void *nexus_grammar_malloc(size_t size) {
    ask(size);
    return list(malloc(with_piece(size)), size, list_now());
}

void *nexus_grammar_calloc(size_t count, size_t size) {
    size_t all = size > 0 && count > SIZE_MAX / size ? SIZE_MAX : count * size;
    ask(all);
    return list(calloc(1, with_piece(all)), all, list_now());
}

void *nexus_grammar_realloc(void *memory, size_t size) {
    if (!memory) {
        return nexus_grammar_malloc(size);
    }
    Piece *piece = (Piece *)memory - 1;
    ask(size > piece->size ? size - piece->size : 0);
    // It goes back to its place in the list, wherever it stands now.
    Piece **link = piece->link;
    unlist(piece);
    return list(realloc(piece, with_piece(size)), size, link);
}

void nexus_grammar_free(void *memory) {
    if (memory) {
        Piece *piece = (Piece *)memory - 1;
        unlist(piece);
        free(piece);
    }
}

typedef struct {
    const char *bytes;
    uint32_t length;
} Text;

static const char *read_text(void *payload, uint32_t at, TSPoint point, uint32_t *length) {
    (void)point;
    const Text *text = payload;
    *length = at < text->length ? text->length - at : 0;
    return *length > 0 ? text->bytes + at : "";
}

static bool progress(TSParseState *state) {
    (void)state;
    return run.is_over(run.context);
}

static void delete_parser(Bounded *bounded) {
    if (bounded->parser) {
        ts_parser_delete(bounded->parser);
        bounded->parser = NULL;
    }
}

Bounded *nexus_grammar_new(void) {
    Bounded *bounded = calloc(1, sizeof(Bounded));
    if (!bounded) {
        fprintf(stderr, "no memory for a parser\n");
        abort();
    }
    return bounded;
}

void nexus_grammar_delete(Bounded *bounded) {
    delete_parser(bounded);
    free(bounded);
}

// Parses a text. No tree of this parser may be alive. When the call does not
// finish, the next one starts with a new parser.
TSTree *nexus_grammar_parse(
    Bounded *bounded,
    const TSLanguage *language,
    const char *bytes,
    uint32_t length,
    size_t most,
    IsOver is_over,
    const void *context,
    int *outcome
) {
    Text text = {bytes, length};
    TSInput input = {.payload = &text, .read = read_text, .encoding = TSInputEncodingUTF8};
    TSParseOptions options = {.payload = NULL, .progress_callback = progress};
    run.held = 0;
    run.most = most > PTRDIFF_MAX ? PTRDIFF_MAX : (ptrdiff_t)most;
    run.is_over = is_over;
    run.context = context;
    run.calls = 0;
    if (setjmp(run.out) != 0) {
        run.bounded = NULL;
        Piece *piece = bounded->pieces;
        while (piece) {
            Piece *after = piece->after;
            free(piece);
            piece = after;
        }
        bounded->pieces = NULL;
        bounded->parser = NULL;
        *outcome = run.why;
        return NULL;
    }
    run.bounded = bounded;
    if (!bounded->parser) {
        bounded->parser = ts_parser_new();
    }
    bool fits = ts_parser_set_language(bounded->parser, language);
    TSTree *tree = NULL;
    if (fits) {
        tree = ts_parser_parse_with_options(bounded->parser, NULL, input, options);
    }
    run.bounded = NULL;
    *outcome = tree ? FINISHED : fits ? STOPPED : UNFIT;
    if (!tree) {
        delete_parser(bounded);
    }
    return tree;
}
