import { Suspense } from 'react';
import { notFound } from 'next/navigation';
import { getClient } from '@/src/lib/client';
import ProductionContent from './ProductionContent';

export const dynamic = 'force-dynamic';

export default function ProductionPage() {
  // Switched on per client; every other deployment has no such page.
  if (!getClient().inventory.productionBoard) notFound();
  return (
    <Suspense fallback={<div className="p-6 text-gray-400">Loading...</div>}>
      <ProductionContent />
    </Suspense>
  );
}
