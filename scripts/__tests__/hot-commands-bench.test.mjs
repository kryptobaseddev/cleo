/** Pure helpers of the hot-commands benchmark (T15058). */
import { describe, expect, it } from 'vitest';
import { hottestFiles, percentile, summarize } from '../bench/hot-commands.mjs';

describe('hot-commands bench helpers', () => {
  it('interpolates percentiles over sorted samples', () => {
    expect(percentile([10, 20, 30, 40], 0.5)).toBe(25);
    expect(percentile([], 0.95)).toBe(0);
    expect(summarize([40, 10, 30, 20])).toEqual({ p50: 25, p95: 38.5 });
  });

  it('attributes profile self time to files, functions, the module loader and GC', () => {
    const frame = (url, functionName, lineNumber = 0) => ({ url, functionName, lineNumber });
    const profile = {
      nodes: [
        { id: 1, callFrame: frame('', '(root)') },
        {
          id: 2,
          callFrame: frame('file:///x/node_modules/@cleocode/core/dist/store/a.js', 'open', 9),
        },
        { id: 3, callFrame: frame('node:internal/modules/esm/utils', 'compileSourceTextModule') },
        { id: 4, callFrame: frame('', '(garbage collector)') },
      ],
      samples: [2, 2, 3, 4],
      // timeDeltas[i + 1] belongs to samples[i] (microseconds).
      timeDeltas: [0, 1000, 1000, 1500, 500],
    };
    const r = hottestFiles(profile);
    expect(r.files[0]).toEqual({ file: '@cleocode/core/dist/store/a.js', ms: 2 });
    expect(r.functions[0]).toEqual({ fn: '@cleocode/core/dist/store/a.js:10 open', ms: 2 });
    expect(r.moduleLoaderMs).toBe(1.5);
    expect(r.gcMs).toBe(0.5);
  });
});
