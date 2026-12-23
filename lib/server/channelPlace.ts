/**
 * Where a channel stands in Discord's own list, for the dashboard's channel
 * pickers: those without a category first, then category by category.
 */

type Placed = { position?: number; parent?: { id: string; name: string; position: number } | null };

/** The category a channel is in; null for one at the top of the list */
export const categoryOf = ({ parent }: Placed) => (parent ? { id: parent.id, name: parent.name } : null);

/** For sorting. A channel's position only counts among those of its own category. */
export const byPlace = (a: Placed, b: Placed) =>
	(a.parent?.position ?? -1) - (b.parent?.position ?? -1) || (a.position ?? 0) - (b.position ?? 0);
