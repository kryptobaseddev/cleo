# Blind comparison of two Council versions

Does a shorter Council lose judgement? Small form: 3 questions, 2 arms, 6 runs, 9 judge calls. **It costs money. Run it only after the owner said yes.**

| Arm | Skill | Agent calls per run |
|---|---|---|
| A | `ct-council` at commit `162b1cec1f` (1.2.0), as it is there | 11 |
| C | This version, with `one-reviewer.md` in place of Phase 2 and lean agents | 7 |

## Steps

1. For each question in `questions.json`, make a checkout at its `commit`. Both arms work in it. Give them only `question` and `scope`. They must not use CLEO, git log after that commit, or the network: the old verdict is there.
2. Run both arms. Change which arm goes first from question to question. Save each verdict (the Phase 3 text only) as `<work>/<question id>/A.md` and `C.md`, and the tokens of each run.
3. `python3 blind.py pack <work>` writes `<work>/judges/<question id>-<1..3>.md`. Each file has the judge brief and the two verdicts as X and Y. Gate tables, weights, run ids and advisor names that tell the arm are taken out; the order is drawn per judge. The key goes to `<work>/key.json`; no judge sees it.
4. Start one fresh agent per judge file, in the checkout of that question, another model family where there is one. Save its JSON answer next to the file as `<question id>-<n>.json`.
5. `python3 blind.py score <work>` opens the key and prints the result.

## Result

C passes when, over the 9 answers, it is not worse than A by more than one point in total on `recommendation`, has no more `false_claims`, misses at most one more of the `must_find` facts, and its runs cost at most half. Anything else: keep five reviewers.

Three questions show a large loss only. The facts in `must_find` were first found by the old version, so the test favours A; a pass of C is the stronger for it.
