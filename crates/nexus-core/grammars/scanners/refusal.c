// Tells the host that a scanner met a state that it cannot save. Each thread
// parses one file at a time and has a mark of its own.
#include <stdbool.h>

#if defined(_MSC_VER) && !defined(__clang__)
#define PER_THREAD __declspec(thread)
#else
#define PER_THREAD _Thread_local
#endif

static PER_THREAD bool has_refused = false;

void nexus_grammar_refuse(void) { has_refused = true; }

bool nexus_grammar_take_refusal(void) {
    bool answer = has_refused;
    has_refused = false;
    return answer;
}
