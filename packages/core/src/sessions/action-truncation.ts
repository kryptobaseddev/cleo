/** Earlier writers recorded an input position, before blanks and duplicates
 * were removed. Only the first cut was identified. A retained position cannot
 * be later than that input position. Never assign a cut to an unrelated step.
 * @internal
 */
export function retainedActionReceipt<T>(receipt: T, actions: unknown): T | undefined {
  if (
    !receipt ||
    typeof receipt !== 'object' ||
    'steps' in receipt ||
    !('step' in receipt) ||
    typeof receipt.step !== 'number' ||
    !Array.isArray(actions)
  )
    return receipt;
  const input = receipt.step;
  const candidates: number[] = [];
  for (let i = 0; i < input && i < actions.length; i++) {
    const step = actions[i];
    if (typeof step === 'string' && step.length >= 490 && step.length <= 500)
      candidates.push(i + 1);
  }
  // Lost inputs cannot be reconstructed. Let the reader flag all plausible
  // steps as possibly clipped when the exact one cannot be established.
  if (candidates.length !== 1) return undefined;
  const step = candidates[0]!;
  return step === input
    ? receipt
    : {
        ...receipt,
        step,
        warning: `Step ${step} was shortened. Check the saved evidence before acting.`,
      };
}
