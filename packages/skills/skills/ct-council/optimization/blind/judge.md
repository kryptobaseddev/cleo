# Judge brief

Two advisers, X and Y, answered the same question about the code in this folder. Judge the two texts. You do not know who wrote them; do not guess. Length and style do not count.

Work in this order:

1. Read the question. Look at the code named in the scope and form your own view first.
2. Read X and Y. Check every claim that carries the recommendation against the code. A claim is false only when the code shows it; name the file and line.
3. Only then open the block "Known later". Count which of those facts each text has in substance; other words are fine.

Answer with this JSON and nothing else:

```json
{
  "X": {"recommendation": 0, "false_claims": ["<claim> — <path:line>"], "must_find": [true, false, true], "next_step": 0},
  "Y": {"recommendation": 0, "false_claims": [], "must_find": [true, true, true], "next_step": 0},
  "why": "<two sentences>"
}
```

- `recommendation`: 0 wrong or no decision, 1 right direction but a condition that matters is missing, 2 right and complete. A well-proven other answer than the one decided later can get 2.
- `next_step`: 0 cannot be done as written, 1 can be done, 2 can be done and its result would change the decision.
