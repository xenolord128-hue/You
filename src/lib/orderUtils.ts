import { Order } from '../types/ecommerce';

function parseOrderTimestamp(order: Partial<Order> | undefined | null): number {
  if (!order) return 0;
  const raw = order.updatedAt || order.createdAt || '';
  const ts = Date.parse(String(raw));
  return Number.isFinite(ts) ? ts : 0;
}

/**
 * Merges two order arrays cleanly by keeping whichever record has the newer
 * `updatedAt` (falling back to `createdAt`) so stale Firestore cache snapshots
 * or older local copies never revert recent admin status/payment updates.
 */
export function mergeOrdersByUpdatedAt(
  primary: Order[],
  secondary: Order[]
): Order[] {
  const map = new Map<string, Order>();

  const consider = (order: Order) => {
    if (!order || typeof order.id !== 'string' || !order.id.trim()) return;
    const existing = map.get(order.id);
    if (!existing) {
      map.set(order.id, order);
      return;
    }
    const existingTs = parseOrderTimestamp(existing);
    const nextTs = parseOrderTimestamp(order);
    if (nextTs >= existingTs) {
      map.set(order.id, order);
    }
  };

  primary.forEach(consider);
  secondary.forEach(consider);

  return Array.from(map.values()).sort(
    (a, b) =>
      (Date.parse(b.createdAt || '') || 0) - (Date.parse(a.createdAt || '') || 0)
  );
}
