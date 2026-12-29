import Link from 'next/link';
import { StackIcon, type StackIconName } from '@/components/stack-icon';

type ProductStatusEntry = {
  product: string;
  status: string;
  available: boolean;
};

// Keep these entry-point labels aligned with the release catalog.
const PRODUCT_STATUS: Record<string, ProductStatusEntry> = {
  harness: {
    product: 'Little Harness',
    status: 'In alpha, on npm as @little-stack/harness@alpha.',
    available: true,
  },
  workflow: {
    product: 'Little Workflow',
    status: 'In alpha, on npm as @little-stack/workflow@alpha.',
    available: true,
  },
  compute: {
    product: 'Little Compute',
    status: 'Not published. The control plane is frozen, so there is no public install yet. UNRELEASED marks what is in the source only.',
    available: false,
  },
  littledb: {
    product: 'LittleDB',
    status: 'In alpha. You need a LittleDB account.',
    available: false,
  },
};

export function ProductStatus({ product }: { product: string | undefined }) {
  const entry = product === undefined ? undefined : PRODUCT_STATUS[product];
  if (entry === undefined) return null;

  return (
    <aside aria-label={`${entry.product} release status`} data-product={product} className={`docs-product-status ${entry.available ? '' : 'docs-product-status-private'}`}>
      <StackIcon name={product as StackIconName} size={28} />
      <p><strong>{entry.product}.</strong> {entry.status} <Link href="/docs/releases">Release notes</Link></p>
    </aside>
  );
}
