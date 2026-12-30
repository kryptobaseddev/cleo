/**
 * Sticky Note ID Generation
 *
 * Generates sequential sticky note IDs (SN-001, SN-002...).
 *
 * @task T5280
 * @epic T5267
 */

import { highestDeletedNumber } from '../store/gone-rows.js';
import { getBrainAccessor } from '../store/memory-accessor.js';
import { getBrainNativeDb } from '../store/memory-sqlite.js';

/**
 * Generate the next sticky note ID.
 *
 * One above the highest SN-XXX ID that exists or was deleted (T16505).
 *
 * @param projectRoot - Project root path
 * @returns Next sticky note ID (e.g., "SN-042")
 */
export async function generateStickyId(projectRoot: string): Promise<string> {
  const accessor = await getBrainAccessor(projectRoot);

  // Get all sticky notes to find the highest ID
  const stickies = await accessor.findStickyNotes({});

  const nativeDb = getBrainNativeDb(projectRoot);
  let maxNum = nativeDb ? highestDeletedNumber(nativeDb, 'brain_sticky_notes') : 0;
  for (const sticky of stickies) {
    const match = sticky.id.match(/^SN-(\d+)$/);
    if (match) {
      const num = parseInt(match[1]!, 10);
      if (num > maxNum) {
        maxNum = num;
      }
    }
  }

  const nextNum = maxNum + 1;
  return `SN-${nextNum.toString().padStart(3, '0')}`;
}
