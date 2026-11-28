export type SyncMessage = {
  id: string;
  itemId?: string;
  turnId?: string;
  role: "user" | "assistant";
  text: string;
  pending?: boolean;
  sealed?: boolean;
};

// Preserve DOM identity and locally visible items until the server confirms them.
export function mergeSnapshot<T extends SyncMessage>(current: T[], snapshot: T[]): T[] {
  const next = [...current];
  const matched = new Set<number>();
  let previousIndex: number | undefined;
  for (const [position, stored] of snapshot.entries()) {
    let index = next.findIndex((live, i) => !matched.has(i) &&
      (live.id === stored.id || (live.itemId && live.itemId === stored.itemId && live.turnId === stored.turnId)));
    if (index < 0) index = next.findIndex((live, i) => !matched.has(i) && !live.itemId &&
      live.turnId === stored.turnId && live.role === stored.role &&
      (live.text === stored.text || (live.role === "assistant" && live.pending)));
    if (index < 0) {
      // Missing older history belongs before the next known message, not after
      // the active reply. Keep locally visible messages absent from the snapshot.
      const following = snapshot.slice(position + 1);
      const anchor = next.findIndex(live => following.some(item =>
        item.id === live.id || (item.itemId && item.itemId === live.itemId && item.turnId === live.turnId)));
      const sameTurn = stored.turnId ? next.findLastIndex(live => live.turnId === stored.turnId) : -1;
      const followsTurn = previousIndex !== undefined && !!stored.turnId && next[previousIndex].turnId === stored.turnId;
      const firstInTurn = sameTurn >= 0 && !followsTurn && stored.role === 'user' &&
        !next.some(live => live.turnId === stored.turnId && live.role === 'user')
        ? next.findIndex(live => live.turnId === stored.turnId) : -1;
      const afterPrevious = previousIndex === undefined ? next.length : previousIndex + 1;
      const insertion = firstInTurn >= 0 ? firstInTurn : followsTurn ? afterPrevious : anchor >= 0 ? anchor
        : sameTurn >= 0 ? sameTurn + 1 : afterPrevious;
      const shifted = [...matched].map(i => i >= insertion ? i + 1 : i);
      matched.clear();
      shifted.forEach(i => matched.add(i));
      next.splice(insertion, 0, stored);
      matched.add(insertion);
      previousIndex = insertion;
      continue;
    }
    matched.add(index);
    previousIndex = index;
    const live = next[index];
    if (live.sealed) continue;
    if (live.itemId && live.pending === false && stored.pending) continue;
    // A stale partial snapshot must never erase streamed characters.
    const text = stored.sealed || stored.text.startsWith(live.text) ? stored.text : live.text;
    const merged = { ...live, ...stored, id: live.id, text };
    next[index] = JSON.stringify(merged) === JSON.stringify(live) ? live : merged;
  }
  // Server snapshots carry the authoritative item order. Correct matched slots
  // without dropping optimistic messages absent from this snapshot.
  const ordered = [...matched].sort((a, b) => a - b);
  const snapshotOrder = snapshot.map(stored => next.find(live =>
    live.id === stored.id || (live.itemId && live.itemId === stored.itemId && live.turnId === stored.turnId) ||
    (!live.itemId && live.turnId === stored.turnId && live.role === stored.role && live.text === stored.text)))
    .filter((item): item is T => !!item);
  if (snapshotOrder.length === ordered.length && new Set(snapshotOrder).size === ordered.length) {
    ordered.forEach((slot, i) => { next[slot] = snapshotOrder[i]; });
  }
  // A partial snapshot can leave unmatched live messages in the middle of a known turn.
  const groups = new Map<string, T[]>();
  for (const item of next) {
    const key = item.turnId ? `turn:${item.turnId}` : `item:${item.id}`;
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  const result = [...groups.values()].flat();
  return result.length === current.length && result.every((item, i) => item === current[i]) ? current : result;
}

export function applyAgentText<T extends SyncMessage>(messages: T[], event: {
  turnId: string; itemId: string; text: string; completed?: boolean;
}): T[] {
  let index = messages.findIndex(item => item.turnId === event.turnId && item.itemId === event.itemId);
  const lastInTurn = index < 0 ? messages.findLastIndex(item => item.turnId === event.turnId) : -1;
  if (index < 0) index = messages.findLastIndex(item => item.role === "assistant" && item.pending && !item.itemId &&
    (item.turnId === event.turnId || (!item.turnId && lastInTurn < 0)));
  const previous = index < 0 ? undefined : messages[index];
  const message = { ...previous, id: previous?.id ?? `${event.turnId}:${event.itemId}`,
    role: "assistant", turnId: event.turnId, itemId: event.itemId,
    text: event.completed ? event.text : (previous?.text ?? "") + event.text,
    pending: !event.completed, sealed: !!event.completed } as T;
  if (index < 0) {
    const insertion = lastInTurn >= 0 ? lastInTurn + 1 : messages.length;
    return [...messages.slice(0, insertion), message, ...messages.slice(insertion)];
  }
  if (previous && !previous.pending && !event.completed) return messages;
  return messages.map((item, i) => i === index ? message : item);
}
