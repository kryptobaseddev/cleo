// Memory for the parser that counts what each thread holds. A file of some
// hundred kilobytes can make the parser take all memory of the machine within its
// time, and the system then ends the process.
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>

#if defined(_WIN32)
#include <malloc.h>
#define SIZE_OF(memory) _msize(memory)
#elif defined(__APPLE__)
#include <malloc/malloc.h>
#define SIZE_OF(memory) malloc_size(memory)
#else
#include <malloc.h>
#define SIZE_OF(memory) malloc_usable_size(memory)
#endif

#include "per_thread.h"

static PER_THREAD ptrdiff_t held = 0;

// The system says how large a piece is, so pieces from before and after this was
// set can be mixed.
static ptrdiff_t size_of(void *memory) { return memory ? (ptrdiff_t)SIZE_OF(memory) : 0; }

// The parser does not ask whether it got its memory.
static void *taken(void *memory, size_t size) {
    if (!memory && size > 0) {
        fprintf(stderr, "no memory for %zu bytes\n", size);
        abort();
    }
    return memory;
}

void *nexus_grammar_malloc(size_t size) {
    void *memory = taken(malloc(size), size);
    held += size_of(memory);
    return memory;
}

void *nexus_grammar_calloc(size_t count, size_t size) {
    void *memory = taken(calloc(count, size), count > 0 ? size : 0);
    held += size_of(memory);
    return memory;
}

void *nexus_grammar_realloc(void *memory, size_t size) {
    ptrdiff_t before = size_of(memory);
    memory = taken(realloc(memory, size), size);
    held += size_of(memory) - before;
    return memory;
}

void nexus_grammar_free(void *memory) {
    held -= size_of(memory);
    free(memory);
}

ptrdiff_t nexus_grammar_memory_held(void) { return held; }
